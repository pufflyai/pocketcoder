import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digestOf } from "@pstdio/pocketcoder-contracts";
import { createVerifiedCheckpointArchive } from "@pstdio/pocketcoder-db/checkpoints";
import { installRecoveryPoint, saveRecoveryPoint } from "./recovery-point";
import { prepareSessionDirectory, recordSessionDirectory } from "./session-directory";

const MiB = 1024 * 1024;

// Stands in for the controller: verifies the uploaded archive, then serves the same bytes back.
function controller(token: string, beforeDownload: () => Promise<void> | undefined) {
  let stored: Uint8Array | undefined;
  let digest = "";
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      if (request.headers.get("authorization") !== `Bearer ${token}`) return new Response(null, { status: 401 });
      if (request.method === "GET") {
        await beforeDownload();
        return new Response(stored);
      }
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
  let beforeDownload: (() => Promise<void>) | undefined;
  const host = controller(token, () => beforeDownload?.());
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
      generation: 1,
    };
    const saved = await saveRecoveryPoint(session, grant);
    expect(saved.id).toBe(grant.pointId);
    expect(saved.archiveDigest).toMatch(/^sha256:[0-9a-f]{64}$/);

    const restored = join(root, "after");
    await installRecoveryPoint(restored, { ...grant, archiveDigest: saved.archiveDigest });
    expect(await readFile(join(restored, "notes.txt"), "utf8")).toBe("written by turn A");
    expect(await readFile(join(restored, "src", "main.ts"), "utf8")).toBe("export const answer = 42;\n");

    const stateDirectory = join(root, "state");
    const state = join(stateDirectory, "session.json");
    const priorMessages = [{ role: "user" as const, content: "full history" }];
    const restorePriorMessages = [{ role: "user" as const, content: "saved history" }];
    const restore = { ...grant, archiveDigest: saved.archiveDigest };
    const run = { priorMessages, restorePriorMessages, restore, signal: new AbortController().signal };
    await recordSessionDirectory(state, 2);
    await writeFile(join(restored, "notes.txt"), "newer local files");
    expect(await prepareSessionDirectory(restored, state, run)).toEqual(priorMessages);
    expect(await readFile(join(restored, "notes.txt"), "utf8")).toBe("newer local files");
    await chmod(join(restored, "src"), 0o000);
    const newerRestore = { ...run, restore: { ...restore, generation: 3 } };
    expect(await prepareSessionDirectory(restored, state, newerRestore)).toEqual(restorePriorMessages);
    expect(await readFile(join(restored, "notes.txt"), "utf8")).toBe("written by turn A");
    expect(await prepareSessionDirectory(restored, state, newerRestore)).toEqual(restorePriorMessages);
    await rm(stateDirectory, { recursive: true });

    // A wrong digest is refused before any file appears.
    const refused = join(root, "refused");
    await expect(installRecoveryPoint(refused, { ...grant, archiveDigest: digestOf("other") })).rejects.toThrow();

    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    beforeDownload = () => {
      entered.resolve();
      return release.promise;
    };
    const abort = new AbortController();
    const pending = installRecoveryPoint(join(root, "canceled"), restore, abort.signal);
    await entered.promise;
    abort.abort();
    release.resolve();
    await expect(pending).rejects.toThrow();
    expect((await readdir(root)).sort()).toEqual(["after", "before"]);
  } finally {
    host.server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});
