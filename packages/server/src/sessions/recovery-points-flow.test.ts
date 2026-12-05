import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHECKPOINT_ARCHIVE_FORMAT,
  type CheckpointArchiveRecord,
  type RecoveryUploadGrant,
  writeCheckpointArchive,
} from "@pstdio/pocketcoder-contracts";
import { createCheckpointCapture } from "@pstdio/pocketcoder-db/checkpoints";
import type { PrincipalRow, WorkspaceRow } from "@pstdio/pocketcoder-runtime-core";
import { fakeProducer, managedFixture } from "./managed-fixture.test";
import { createSessionRecovery, type PlacementLauncher } from "./recovery";
import { type RecoveryArchives, recoveryArchives } from "./recovery-archives";
import { sdkClient } from "./sdk-fixture.test";

const MiB = 1024 * 1024;
// The archive a producer uploads: the session directory in PocketCoder's checkpoint format.
async function upload(
  archives: RecoveryArchives,
  grant: RecoveryUploadGrant,
  files: Record<string, string>,
  mountName = "session",
) {
  const root = await mkdtemp(join(tmpdir(), "pc-recovery-root-"));
  const scratch = await mkdtemp(join(tmpdir(), "pc-recovery-scratch-"));
  for (const [name, content] of Object.entries(files)) await writeFile(join(root, name), content);
  const policy = { name: mountName, target: root, maxBytes: MiB, maxFiles: 100 };
  const capture = await createCheckpointCapture([{ root, policy }], {
    directory: scratch,
    maxIndexBytes: MiB,
    maxQueueBytes: MiB,
    check() {},
  });
  async function* records(): AsyncGenerator<CheckpointArchiveRecord> {
    for await (const entry of capture.entries()) {
      if (entry.kind === "file") yield { entry, payload: await capture.openPayload(entry) };
      else {
        await capture.validateEntry(entry);
        yield { entry };
      }
    }
  }
  const header = {
    format: CHECKPOINT_ARCHIVE_FORMAT as typeof CHECKPOINT_ARCHIVE_FORMAT,
    checkpoint_id: grant.pointId,
    workspace_id: grant.workspaceId,
    template_digest: grant.templateDigest,
    mounts: capture.mounts,
  };
  try {
    const body = writeCheckpointArchive(header, records(), { maxArchiveBytes: 4 * MiB });
    const request = new Request(grant.url, {
      method: "PUT",
      headers: { authorization: `Bearer ${grant.token}` },
      body,
    });
    return await archives.upload(request, grant.pointId);
  } finally {
    await capture.close();
    await rm(root, { recursive: true, force: true });
    await rm(scratch, { recursive: true, force: true });
  }
}

test("a saved turn restores on replacement compute with history through that turn", async () => {
  const producer = fakeProducer();
  const directory = await mkdtemp(join(tmpdir(), "pc-recovery-"));
  let archives: RecoveryArchives | undefined;
  const m = await managedFixture(producer.server.port, {
    recovery: (store) => {
      archives ??= recoveryArchives({ store, directory, agentUrl: "http://agent.test" });
      return archives;
    },
  });
  const launched: Awaited<ReturnType<typeof m.launch>>[] = [];
  const launcher: PlacementLauncher = {
    async create(_principal: PrincipalRow, _body, _key, workspaceId) {
      const next = launched[0] ?? (await m.launch(workspaceId));
      launched[0] = next;
      return (await m.f.store.getWorkspace(next.id)) as WorkspaceRow;
    },
    async stop(_principal, id) {
      await m.f.store.transition(id, { from: ["ready", "connected"], to: "terminating", at: new Date() });
      await m.f.store.transition(id, { from: ["terminating"], to: "canceled", at: new Date() });
      await m.f.store.managed.capacity.cleanup(id, 0, "provider_fenced", new Date());
      await m.f.store.managed.requests.completeCleanup(id);
    },
  };
  try {
    if (!archives) throw new Error("Missing recovery service");
    const sessionId = await m.session();
    await m.submit(sessionId, "run A");
    await m.settle();
    const [a] = producer.sent("run A");
    if (!a?.recovery) throw new Error("The request carried no recovery grant");
    expect(a.restore).toBeUndefined();
    const saved = await upload(archives, a.recovery, { "notes.txt": "written by A" });
    expect({ status: saved.status, body: saved.status === 200 ? "" : await saved.clone().text() }).toEqual({
      status: 200,
      body: "",
    });
    const { archiveDigest } = (await saved.json()) as { archiveDigest: string };
    expect((await upload(archives, a.recovery, { "notes.txt": "replayed" })).status).toBe(401);
    producer.complete(a.requestId, "done A", { recoveryPoint: { id: a.recovery.pointId, archiveDigest } });
    await m.settle();
    // Clients see which completed turn the session's files would restore from.
    const { client } = await sdkClient(m);
    const view = await client.sessions.conversation(sessionId);
    expect(view.recoveryPoint?.turnId).toBe(view.requests[0]?.turnId);

    // B completes without saving its files, so A stays the session's recovery point.
    await m.submit(sessionId, "run B");
    await m.settle();
    const [b] = producer.sent("run B");
    expect(b?.restore).toBeUndefined();
    if (!b?.recovery) throw new Error("Missing upload grant");
    const invalid = await upload(archives, b.recovery, { "notes.txt": "not a session archive" }, "other");
    expect(invalid.status).toBe(422);
    producer.complete(b?.requestId ?? "", "done B");
    await m.settle();

    // The compute ends; the session moves to new compute and its next request restores A.
    await m.submit(sessionId, "run C");
    await m.f.store.endWorkspaceRuntime(m.f.id, m.f.runtime.incarnationId, new Date());
    const recovery = createSessionRecovery({ store: m.f.store, launcher });
    for (let i = 0; i < 5; i++) await recovery.tick();
    const replacement = launched[0];
    if (!replacement) throw new Error("Missing replacement");
    for (let i = 0; i < 3; i++) {
      await replacement.dispatcher.tick();
      await replacement.dispatcher.drain();
    }
    const [c] = producer.sent("run C");
    expect(c?.restore).toMatchObject({ pointId: a.recovery.pointId, archiveDigest, workspaceId: m.f.id });
    expect(c?.priorMessages).toEqual([
      { role: "user", content: "run A" },
      { role: "assistant", content: "done A" },
      { role: "user", content: "run B" },
      { role: "assistant", content: "done B" },
    ]);
    expect(c?.restorePriorMessages).toEqual([
      { role: "user", content: "run A" },
      { role: "assistant", content: "done A" },
    ]);
    const restore = c?.restore;
    if (!restore) throw new Error("Missing restore grant");
    const read = (token: string) =>
      archives?.download(
        new Request(restore.url, { headers: { authorization: `Bearer ${token}` } }),
        restore.pointId,
      ) as Promise<Response>;
    const bytes = new Uint8Array(await (await read(restore.token)).arrayBuffer());
    expect(`sha256:${createHash("sha256").update(bytes).digest("hex")}`).toBe(archiveDigest);
    expect((await read(restore.token)).status).toBe(401);
    expect((await read("wrong-token")).status).toBe(401);

    // Without A's archive, as after restoring a data folder from an older backup, the next
    // request skips the restore and carries the full history instead.
    producer.complete(c.requestId, "done C");
    for (let i = 0; i < 3; i++) {
      await replacement.dispatcher.tick();
      await replacement.dispatcher.drain();
    }
    await rm(join(directory, "recovery-points"), { recursive: true, force: true });
    await m.submit(sessionId, "run D");
    for (let i = 0; i < 3; i++) {
      await replacement.dispatcher.tick();
      await replacement.dispatcher.drain();
    }
    const [d] = producer.sent("run D");
    expect(d?.restore).toBeUndefined();
    expect(d?.priorMessages?.map((message) => message.content)).toEqual([
      "run A",
      "done A",
      "run B",
      "done B",
      "run C",
      "done C",
    ]);
    if (!d?.recovery) throw new Error("Missing replacement upload grant");
    await mkdir(join(directory, "recovery-points"), { recursive: true, mode: 0o700 });
    const replacementRuntime = (await m.f.store.getWorkspace(replacement.id))?.runtimeRegistration;
    if (!replacementRuntime) throw new Error("Missing replacement runtime");
    await m.f.store.endWorkspaceRuntime(replacement.id, replacementRuntime.incarnationId, new Date());
    expect((await upload(archives, d.recovery, { "notes.txt": "from an ended runtime" })).status).toBe(401);

    // B's grant never produced a point; once it expires the sweep forgets it. A stays.
    const later = recoveryArchives({
      store: m.f.store,
      directory,
      agentUrl: "http://agent.test",
      now: () => new Date(Date.now() + 2 * 60 * 60_000),
    });
    expect(await later.sweep()).toBeGreaterThanOrEqual(1);
    expect((await m.f.store.managed.recoveryPoints.latest(m.f.principal.id, sessionId))?.id).toBe(a.recovery.pointId);
  } finally {
    for (const next of launched) await next.dispose();
    await m.f.dispose();
    producer.server.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
});
