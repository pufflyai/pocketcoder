import type { ManagedCapacityRecord } from "@pstdio/pocketcoder-runtime-contracts";
import { eq } from "drizzle-orm";
import { type DatabaseContext, notifyChange, type Transaction } from "../../database/context";
import { lockStorageCapacity } from "../persistence/reservation-capacity";
import { sessionWriter } from "../sessions/observations";
import { transitionWorkspace } from "../workspaces/transitions";
import { lockCapacityOwner } from "./capacity-locks";

type Tables = DatabaseContext["tables"];
type Profile = Tables["managedProfiles"]["$inferSelect"];

function pastWarmPeriod(record: ManagedCapacityRecord, profiles: Profile[], at: Date, lastResumedAt?: Date | null) {
  const profile = profiles.find((p) => p.principalId === record.principalId && p.name === record.profile);
  if (!profile?.idleSeconds) return false;
  const lastActivity = Math.max(Date.parse(record.lastUsedAt), lastResumedAt?.getTime() ?? 0);
  return lastActivity + profile.idleSeconds * 1000 <= at.getTime();
}

async function workspaceIsBusy(context: DatabaseContext, tx: Transaction, workspaceId: string) {
  const { conversationRequests: requests } = context.tables;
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
  pause: boolean,
) {
  const writer = sessionWriter(context);
  const sessions = await Promise.all(
    record.sessions
      .filter((s) => !s.stoppedAt)
      .map((s) => writer.read(tx, { principalId: record.principalId, sessionId: s.sessionId })),
  );
  // Accepted work that has not been sent yet still needs this compute.
  if (sessions.some((session) => session.queueCount > 0 || (pause && session.resumeRequestedAt))) return false;
  if (pause) {
    const workspace = await transitionWorkspace(context, tx, workspaceId, { from: ["ready"], to: "pausing", at });
    if (!workspace) return false;
  } else {
    await tx
      .update(context.tables.managedCapacity)
      .set({ record: { ...record, drainingAt: at.toISOString() } })
      .where(eq(context.tables.managedCapacity.workspaceId, workspaceId));
  }
  for (const { principalId, sessionId, session } of sessions)
    if (session.state !== "closed" && session.state !== "suspended")
      await writer.update(tx, { principalId, sessionId }, session.revision, "suspended", reason);
  return pause;
}

// E2B keeps the same workspace and session bindings through a native pause. Other providers drain.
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
  const paused = await context.db.transaction(async (tx) => {
    await lockStorageCapacity(context, tx);
    const record = await lockCapacityOwner(context, tx, workspaceId);
    if (!record || record.state === "released" || record.drainingAt) return;
    const { workspaces } = context.tables;
    const [workspace] = await tx.select().from(workspaces).where(eq(workspaces.id, workspaceId));
    if (!workspace || (workspace.state !== "ready" && (idleProfiles || workspace.state !== "paused"))) return;
    const pause = Boolean(idleProfiles && workspace.providerKind === "e2b" && workspace.runtimeRegistration?.readyAt);
    if (idleProfiles && !pastWarmPeriod(record, idleProfiles, at, pause ? workspace.lastActivityAt : null)) return;
    if (await workspaceIsBusy(context, tx, workspaceId)) return;
    return drain(context, tx, workspaceId, record, at, reason, pause);
  });
  if (paused) notifyChange(context, workspaceId);
}
