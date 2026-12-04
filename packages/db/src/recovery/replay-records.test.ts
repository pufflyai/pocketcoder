import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createPGliteFixture, insertTestWorkspace } from "../test-fixtures";
import { createRecordReplay } from "./replay-records";

type Fixture = Awaited<ReturnType<typeof createPGliteFixture>>;

// A workspace with history, logs, retained storage and a ready checkpoint.
async function retainedWorkspace(f: Fixture) {
  const workspace = await insertTestWorkspace(f, "purged");
  const at = new Date();
  await f.store.appendWorkspaceMessage({
    workspaceId: workspace.id,
    messageId: "m",
    role: "user",
    content: "private",
    occurredAt: at,
    metadata: {},
    createdAt: at,
  });
  await f.store.appendLogs(workspace.id, [
    { stream: "stdout", content: new TextEncoder().encode("log"), occurredAt: at },
  ]);
  const storageId = randomUUID();
  await f.store.insertWorkspaceStorage({
    id: storageId,
    workspaceId: workspace.id,
    principalId: f.principal.id,
    providerKind: "filesystem",
    providerRef: { kind: "filesystem", root: "/tmp/none" },
    state: "retained",
    mountManifest: [],
    logicalBytes: null,
    fileCount: null,
    retainedUntil: null,
    createdAt: at,
    updatedAt: at,
    deletedAt: null,
    lastErrorCode: null,
  } as never);
  const checkpointId = randomUUID();
  await f.store.insertCheckpoint({
    id: checkpointId,
    workspaceId: workspace.id,
    principalId: f.principal.id,
    storageId,
    parentCheckpointId: null,
    state: "ready",
    reasonCode: null,
    providerKind: "filesystem",
    providerRef: { kind: "filesystem", root: "/tmp/none" },
    templateSnapshot: workspace.templateSnapshot,
    templateDigest: workspace.templateDigest,
    sourceProvenance: null,
    manifest: null,
    manifestDigest: null,
    logicalBytes: 1,
    storedBytes: 1,
    fileCount: 1,
    conversationRestore: "filesystem_only",
    label: null,
    createdAt: at,
    updatedAt: at,
    readyAt: at,
    expiresAt: null,
    deletedAt: null,
  });
  return { workspace, checkpointId, at };
}

// A PostgreSQL restore rolls content back; the journal brings purges and deletions forward again.
test("replaying a purge removes the workspace's content again, and a deleted checkpoint stays deleted", async () => {
  const f = await createPGliteFixture("pc-replay-purge");
  try {
    const { workspace, checkpointId, at } = await retainedWorkspace(f);
    const replay = createRecordReplay(f.context);
    await replay({
      kind: "workspace_purged",
      principalId: f.principal.id,
      workspaceId: workspace.id,
      at: at.toISOString(),
    });
    await replay({ kind: "checkpoint_deleted", principalId: f.principal.id, checkpointId, at: at.toISOString() });
    expect(await f.store.readWorkspaceConversation(workspace.id, 0, 10)).toEqual([]);
    expect(await f.store.readLogs(workspace.id, 0, 10)).toEqual([]);
    expect((await f.store.getConversationState(workspace.id))?.status).toBe("deleted");
    expect((await f.store.getCheckpoint(checkpointId))?.state).toBe("deleted");
  } finally {
    await f.dispose();
  }
});

// Older releases replay only `checkpoint_deleted` for checkpoints, so a purge must journal one for
// each checkpoint it deletes. Otherwise a restore before the purge shows them as ready again.
test("a database restored from before a purge keeps the purged workspace's checkpoints deleted", async () => {
  const f = await createPGliteFixture("pc-replay-purge-journal", "disk");
  try {
    const { workspace, checkpointId, at } = await retainedWorkspace(f);
    await f.store.insertOperation({
      id: randomUUID(),
      principalId: f.principal.id,
      kind: "purge",
      state: "pending",
      idempotencyKey: "purge",
      requestDigest: "purge",
      workspaceId: workspace.id,
      checkpointId: null,
      resultWorkspaceId: null,
      reasonCode: null,
      attemptCount: 0,
      createdAt: at,
      updatedAt: at,
      completedAt: null,
    });
    const events = f.store.journalSnapshot().records.map((record) => record.event);
    expect(events).toContainEqual({
      kind: "checkpoint_deleted",
      principalId: f.principal.id,
      checkpointId,
      at: at.toISOString(),
    });
    // The restored row is still ready; only the journal can delete it again.
    const replay = createRecordReplay(f.context);
    for (const event of events) await replay(event);
    expect((await f.store.getCheckpoint(checkpointId))?.state).toBe("deleted");
  } finally {
    await f.dispose();
  }
});
