import { and, eq, inArray } from "drizzle-orm";
import type { DatabaseContext, Transaction } from "../../database/context";
import { lockStorageCapacity } from "../persistence/reservation-capacity";
import { sessionWriter } from "../sessions/observations";

type Tables = DatabaseContext["tables"];
type Capacity = Tables["managedCapacity"]["$inferSelect"];
type Profile = Tables["managedProfiles"]["$inferSelect"];

// Compute whose profile's warm period has passed since its last request activity. Like the idle
// victim, only a ready workspace with no running execution is drained (see busyWorkspaces).
function pastWarmPeriod(rows: Capacity[], profiles: Profile[], at: Date) {
  return rows.filter(({ record }) => {
    const profile = profiles.find((p) => p.principalId === record.principalId && p.name === record.profile);
    if (!profile?.idleSeconds || record.drainingAt) return false;
    return Date.parse(record.lastUsedAt) + profile.idleSeconds * 1000 <= at.getTime();
  });
}

async function busyWorkspaces(context: DatabaseContext, tx: Transaction, ids: string[]) {
  const { workspaces, conversationRequests: requests } = context.tables;
  const ready = await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(and(inArray(workspaces.id, ids), eq(workspaces.state, "ready")));
  const running = await tx
    .select({ workspaceId: requests.workspaceId, execution: requests.execution })
    .from(requests)
    .where(inArray(requests.workspaceId, ids));
  return new Set(
    ids.filter(
      (id) =>
        !ready.some((workspace) => workspace.id === id) ||
        running.some((q) => q.workspaceId === id && q.execution && !q.execution.finalizedAt),
    ),
  );
}

async function drain(context: DatabaseContext, tx: Transaction, row: Capacity, at: Date, reason: string) {
  const writer = sessionWriter(context);
  const sessions = await Promise.all(
    row.record.sessions
      .filter((s) => !s.stoppedAt)
      .map((s) => writer.read(tx, { principalId: row.record.principalId, sessionId: s.sessionId })),
  );
  // Accepted work that has not been sent yet still needs this compute.
  if (sessions.some((session) => session.queueCount > 0)) return;
  await tx
    .update(context.tables.managedCapacity)
    .set({ record: { ...row.record, drainingAt: at.toISOString() } })
    .where(eq(context.tables.managedCapacity.workspaceId, row.workspaceId));
  for (const { principalId, sessionId, session } of sessions)
    if (session.state !== "closed" && session.state !== "suspended")
      await writer.update(tx, { principalId, sessionId }, session.revision, "suspended", reason);
}

// Releases compute that its profile's warm period (idleSeconds) has left unused. The usual drain
// then stops it and frees its capacity; its sessions place again when they next have work.
export async function drainIdleCapacity(context: DatabaseContext, at: Date) {
  await context.db.transaction(async (tx) => {
    const profiles = (await tx.select().from(context.tables.managedProfiles)).filter((p) => p.idleSeconds);
    if (profiles.length === 0) return;
    await lockStorageCapacity(context, tx);
    const rows = pastWarmPeriod(await tx.select().from(context.tables.managedCapacity).for("update"), profiles, at);
    if (rows.length === 0) return;
    const busy = await busyWorkspaces(
      context,
      tx,
      rows.map((row) => row.workspaceId),
    );
    for (const row of rows) if (!busy.has(row.workspaceId)) await drain(context, tx, row, at, "workspace_idle");
  });
}

// A purge must remove a workspace that other sessions still use. They move to new compute and
// restore their own saved files; busy compute is left for a later call.
export async function drainForPurge(context: DatabaseContext, workspaceId: string, at: Date) {
  await context.db.transaction(async (tx) => {
    await lockStorageCapacity(context, tx);
    const [row] = await tx
      .select()
      .from(context.tables.managedCapacity)
      .where(eq(context.tables.managedCapacity.workspaceId, workspaceId))
      .for("update");
    if (!row || row.record.drainingAt || (await busyWorkspaces(context, tx, [workspaceId])).size) return;
    await drain(context, tx, row, at, "workspace_draining");
  });
}
