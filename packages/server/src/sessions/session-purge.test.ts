import { expect, test } from "bun:test";
import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FilesystemStorageDriver } from "@pstdio/pocketcoder-drivers";
import { fakeProducer, managedFixture } from "./managed-fixture.test";
import { createSessionRecovery } from "./recovery";
import { type RecoveryArchives, recoveryArchives } from "./recovery-archives";
import { replacementLauncher, upload } from "./recovery-fixture.test";
import { sdkClient } from "./sdk-fixture.test";

test("purge removes every generation's compute, saved files and history; a retry returns the same receipt", async () => {
  const producer = fakeProducer();
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pc-purge-")));
  let archives: RecoveryArchives | undefined;
  const m = await managedFixture(producer.server.port, {
    recovery: (store) => {
      archives ??= recoveryArchives({ store, directory, agentUrl: "http://agent.test" });
      return archives;
    },
  });
  const { launched, launcher } = replacementLauncher(m);
  try {
    if (!archives) throw new Error("Missing recovery service");
    // Generation 1 saves turn A. Its compute ends, and generation 2 restores A on new compute.
    const sessionId = await m.session();
    await m.submit(sessionId, "run A");
    await m.settle();
    const [a] = producer.sent("run A");
    if (!a?.recovery) throw new Error("The request carried no recovery grant");
    const saved = await upload(archives, a.recovery, { "notes.txt": "written by A" });
    const { archiveDigest } = (await saved.json()) as { archiveDigest: string };
    producer.complete(a.requestId, "done A", { recoveryPoint: { id: a.recovery.pointId, archiveDigest } });
    await m.settle();
    await m.submit(sessionId, "run B");
    await m.f.store.endWorkspaceRuntime(m.f.id, m.f.runtime.incarnationId, new Date());
    const recovery = createSessionRecovery({ store: m.f.store, launcher });
    for (let i = 0; i < 5; i++) await recovery.tick();
    const replacement = launched[0];
    if (!replacement) throw new Error("Missing replacement");
    const settleReplacement = async () => {
      for (let i = 0; i < 3; i++) {
        await replacement.dispatcher.tick();
        await replacement.dispatcher.drain();
      }
    };
    await settleReplacement();
    const [b] = producer.sent("run B");
    const restore = b?.restore;
    if (!b || !restore) throw new Error("Missing restore grant");
    producer.complete(b.requestId, "done B");
    await settleReplacement();

    // Purge closes the session first. A retry after a lost reply returns the same receipt.
    // The fixture template declares persistence mounts, so workspace purge needs a storage driver.
    const storageDriver = new FilesystemStorageDriver({
      workspaceRoot: join(directory, "workspaces"),
      checkpointRoot: join(directory, "checkpoints"),
    });
    const { client, server } = await sdkClient(m, { storageDriver });
    const inputId = crypto.randomUUID();
    await client.sessions.upload(sessionId, {
      inputId,
      name: "private.txt",
      mediaType: "text/plain",
      bytes: new TextEncoder().encode("purge this attachment before its retention ends"),
    });
    const input = await m.f.store.managed.files.upload(m.keyId, sessionId, inputId);
    expect((await m.f.store.inputs.get(input.reference.workspaceId, inputId))?.state).toBe("ready");
    const accepted = await client.sessions.purge(sessionId);
    expect(accepted).toMatchObject({ sessionId, state: "pending", completedAt: null });
    expect(accepted.workspaces.map((workspace) => workspace.workspaceId).sort()).toEqual(
      [m.f.id, replacement.id].sort(),
    );
    expect(await client.sessions.purge(sessionId)).toEqual(accepted);
    // Each round lets close settle, sweeps the closed session's saved files and waits for the
    // workspace purges the session purge started.
    for (let i = 0; i < 10 && (await client.sessions.purge(sessionId)).state === "pending"; i++) {
      await recovery.tick();
      await m.settle();
      await settleReplacement();
      await archives.sweep();
      await server.sessionPurge.tick();
      await server.persistence.retryPurges();
    }

    // Both generations' workspaces are purged, and the receipt names them.
    const done = await client.sessions.purge(sessionId);
    expect(done).toMatchObject({ sessionId, state: "completed", acceptedAt: accepted.acceptedAt });
    expect(done.workspaces.map((workspace) => workspace.workspaceId).sort()).toEqual([m.f.id, replacement.id].sort());
    for (const workspace of done.workspaces) {
      expect(workspace.purgedAt).not.toBeNull();
      expect((await m.f.store.getWorkspace(workspace.workspaceId))?.purgeRequestedAt).not.toBeNull();
    }

    // No saved files remain, so the old restore grant finds nothing.
    expect(await m.f.store.managed.recoveryPoints.latest(m.f.principal.id, sessionId)).toBeNull();
    expect(await readdir(join(directory, "recovery-points"))).toEqual([]);
    const stale = await archives.download(
      new Request(restore.url, { headers: { authorization: `Bearer ${restore.token}` } }),
      restore.pointId,
    );
    expect(stale.status).toBe(401);

    // The history is gone, and the session cannot be resumed or used again.
    expect((await client.sessions.history(sessionId)).records).toEqual([]);
    expect((await m.f.store.inputs.get(input.reference.workspaceId, inputId))?.state).toBe("expired");
    await expect(client.sessions.resume(sessionId)).rejects.toMatchObject({ code: "session.closed" });
    expect(await client.sessions.purge(sessionId)).toEqual(done);
  } finally {
    for (const next of launched) await next.dispose();
    await m.f.dispose();
    producer.server.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);
