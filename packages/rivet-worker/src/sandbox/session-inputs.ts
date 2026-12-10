import { createHash } from "node:crypto";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InputObjectReference, SessionInputGrant } from "@pstdio/pocketcoder-contracts";
import { hostDirMount } from "@rivet-dev/agentos-core";
import { WORKSPACE_ROOT, type WorkspaceSandbox } from "./agentos-sandbox";

type Input = Pick<InputObjectReference, "fileId" | "name" | "mediaType" | "sizeBytes" | "digest">;
type Mounts = Pick<WorkspaceSandbox["filesystem"], "mkdir" | "mount" | "unmount">;

async function download(grant: SessionInputGrant, file: Input, path: string, signal: AbortSignal) {
  const output = await open(path, "wx", 0o444);
  try {
    const response = await fetch(`${grant.url}/${file.fileId}`, {
      headers: { authorization: `Bearer ${grant.token}` },
      redirect: "error",
      signal,
    });
    const body = response.body;
    if (!response.ok || !body) {
      await body?.cancel();
      throw new Error(`Input download failed (HTTP ${response.status})`);
    }
    const hash = createHash("sha256");
    let size = 0;
    async function* verifiedBytes(stream: ReadableStream<Uint8Array>) {
      for await (const chunk of stream) {
        size += chunk.length;
        if (size > file.sizeBytes) throw new Error("Input exceeds the accepted size");
        hash.update(chunk);
        yield chunk;
      }
    }
    await output.writeFile(verifiedBytes(body));
    if (size !== file.sizeBytes || `sha256:${hash.digest("hex")}` !== file.digest)
      throw new Error("Input digest does not match the accepted file");
  } finally {
    await output.close();
  }
}

export async function stageSessionInputs(
  files: Mounts,
  sessionId: string,
  grant: SessionInputGrant,
  inputs: Input[],
  signal: AbortSignal,
) {
  // Keep the mount outside the conversation folder. Only the controller retains attachment bytes.
  const directory = `${WORKSPACE_ROOT}/.pocketcoder-inputs/${sessionId}`;
  const scratch = await mkdtemp(join(tmpdir(), "pocketcoder-inputs-"));
  const contents = join(scratch, "files");
  const clean = () => rm(scratch, { recursive: true, force: true });
  try {
    await mkdir(contents, { mode: 0o755 });
    for (const file of inputs) await download(grant, file, join(contents, file.fileId), signal);
    await writeFile(join(contents, "manifest.json"), JSON.stringify({ objects: inputs }), { mode: 0o444 });
    signal.throwIfAborted();
    await files.mkdir(directory, { recursive: true });
    await files.mount(hostDirMount(directory, contents, { readOnly: true }));
  } catch (error) {
    await clean();
    throw error;
  }
  return {
    directory,
    async close() {
      try {
        await files.unmount(directory);
      } finally {
        await clean();
      }
    },
  };
}
