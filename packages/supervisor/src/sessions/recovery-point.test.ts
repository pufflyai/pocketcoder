import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digestOf } from "@pstdio/pocketcoder-contracts";
import { createVerifiedCheckpointArchive } from "@pstdio/pocketcoder-db/checkpoints";
import { installRecoveryPoint, saveRecoveryPoint } from "./recovery-point";

const MiB = 1024 * 1024;

// Stands in for the controller: verifies the uploaded archive, then serves the same bytes back.
function controller(token: string) {
  let stored: Uint8Array | undefined;
  let digest = "";
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      if (request.headers.get("authorization") !== `Bearer ${token}`) return new Response(null, { status: 401 });
      if (request.method === "GET") return new Response(stored);
      const scratch = await mkdtemp(join(tmpdir(), "pc-recovery-verify-"));
      const bytes = new Uint8Array(await request.arrayBuffer());
      const copy = new Response(bytes.slice()).body as ReadableStream<Uint8Array>;
      const verified = await createVerifiedCheckpointArchive(copy, {
        directory: scratch,
        maxArchiveBytes: 4 * MiB,
        maxIndexBytes: 4 * MiB,
        check() {},
        async authorizeHeader() {},
      });
      digest = verified.receipt.archiveDigest;
      await verified.close();
      await rm(scratch, { recursive: true, force: true });
      stored = bytes;
      return Response.json({ archiveDigest: digest });
    },
  });
  return { server, url: `http://127.0.0.1:${server.port}/archive` };
}

test("a session directory saved after a turn installs into a fresh directory with the same bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "pc-recovery-"));
  const token = "t".repeat(40);
  const host = controller(token);
  try {
    const session = join(root, "before");
    await mkdir(join(session, "src"), { recursive: true });
    await writeFile(join(session, "notes.txt"), "written by turn A");
    await writeFile(join(session, "src", "main.ts"), "export const answer = 42;\n");
    const grant = {
      url: host.url,
      token,
      pointId: crypto.randomUUID(),
      workspaceId: crypto.randomUUID(),
      templateDigest: digestOf("template"),
    };
    const saved = await saveRecoveryPoint(session, grant);
    expect(saved.id).toBe(grant.pointId);
    expect(saved.archiveDigest).toMatch(/^sha256:[0-9a-f]{64}$/);

    const restored = join(root, "after");
    await installRecoveryPoint(restored, { ...grant, archiveDigest: saved.archiveDigest });
    expect(await readFile(join(restored, "notes.txt"), "utf8")).toBe("written by turn A");
    expect(await readFile(join(restored, "src", "main.ts"), "utf8")).toBe("export const answer = 42;\n");

    // A wrong digest is refused before any file appears.
    const refused = join(root, "refused");
    await expect(installRecoveryPoint(refused, { ...grant, archiveDigest: digestOf("other") })).rejects.toThrow();
  } finally {
    host.server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});
