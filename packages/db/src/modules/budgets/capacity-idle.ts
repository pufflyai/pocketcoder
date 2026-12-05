import type { ManagedCapacityRecord } from "@pstdio/pocketcoder-runtime-contracts";
import { and, eq } from "drizzle-orm";
import type { DatabaseContext, Transaction } from "../../database/context";
import { lockStorageCapacity } from "../persistence/reservation-capacity";
import { sessionWriter } from "../sessions/observations";
import { lockCapacityOwner } from "./capacity-locks";

type Tables = DatabaseContext["tables"];
type Profile = Tables["managedProfiles"]["$inferSelect"];

function pastWarmPeriod(record: ManagedCapacityRecord, profiles: Profile[], at: Date) {
  const profile = profiles.find((p) => p.principalId === record.principalId && p.name === record.profile);
  if (!profile?.idleSeconds) return false;
  return Date.parse(record.lastUsedAt) + profile.idleSeconds * 1000 <= at.getTime();
}

async function workspaceIsBusy(context: DatabaseContext, tx: Transaction, workspaceId: string) {
  const { workspaces, conversationRequests: requests } = context.tables;
  const [ready] = await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(and(eq(workspaces.id, workspaceId), eq(workspaces.state, "ready")));
  if (!ready) return true;
  const running = await tx
    .select({ execution: requests.execution })
    .from(requests)
    .where(eq(requests.workspaceId, workspaceId));
  return running.some((q) => q.execution && !q.execution.finalizedAt);
}

async function drain(
  context: DatabaseContext,
  tx: Transaction,
  workspaceId: string,
  record: ManagedCapacityRecord,
  at: Date,
  reason: string,
) {
  const writer = sessionWriter(context);
  const sessions = await Promise.all(
    record.sessions
      .filter((s) => !s.stoppedAt)
      .map((s) => writer.read(tx, { principalId: record.principalId, sessionId: s.sessionId })),
  );
  // Accepted work that has not been sent yet still needs this compute.
  if (sessions.some((session) => session.queueCount > 0)) return;
  await tx
    .update(context.tables.managedCapacity)
    .set({ record: { ...record, drainingAt: at.toISOString() } })
    .where(eq(context.tables.managedCapacity.workspaceId, workspaceId));
  for (const { principalId, sessionId, session } of sessions)
    if (session.state !== "closed" && session.state !== "suspended")
      await writer.update(tx, { principalId, sessionId }, session.revision, "suspended", reason);
}

// Releases compute that its profile's warm period (idleSeconds) has left unused. The usual drain
// then stops it and frees its capacity; its sessions place again when they next have work.
export async function drainIdleCapacity(context: DatabaseContext, at: Date) {
  const { db, tables } = context;
  const profiles = (await db.select().from(tables.managedProfiles)).filter((p) => p.idleSeconds);
  if (profiles.length === 0) return;
  const rows = await db.select().from(tables.managedCapacity);
  for (const { workspaceId, record } of rows) {
    if (record.state === "released" || record.drainingAt || !pastWarmPeriod(record, profiles, at)) continue;
    await drainWorkspace(context, workspaceId, at, "workspace_idle", profiles);
  }
}

// A purge must remove a workspace that other sessions still use. They move to new compute and
// restore their own saved files; busy compute is left for a later call.
export async function drainForPurge(context: DatabaseContext, workspaceId: string, at: Date) {
  await drainWorkspace(context, workspaceId, at, "workspace_draining");
}

async function drainWorkspace(
  context: DatabaseContext,
  workspaceId: string,
  at: Date,
  reason: string,
  idleProfiles?: Profile[],
) {
  await context.db.transaction(async (tx) => {
    await lockStorageCapacity(context, tx);
    const record = await lockCapacityOwner(context, tx, workspaceId);
    if (!record || record.state === "released" || record.drainingAt) return;
    if (idleProfiles && !pastWarmPeriod(record, idleProfiles, at)) return;
    if (await workspaceIsBusy(context, tx, workspaceId)) return;
    await drain(context, tx, workspaceId, record, at, reason);
  });
}
