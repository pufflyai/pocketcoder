import { eq } from "drizzle-orm";
import type { DatabaseContext, Transaction } from "../../database/context";
import { pendingWorkspaceLeases } from "../secrets/lease-fence";
import { sessionWriter } from "../sessions/observations";
import { parallel } from "./capacity-capabilities";

type Tables = DatabaseContext["tables"];
type Session = Tables["managedSessions"]["$inferSelect"];

function canYield(row: Session, workspaceId: string, incarnationId: string, generation: number) {
  return (
    row.binding?.workspaceId === workspaceId &&
    row.binding.incarnationId === incarnationId &&
    row.binding.generation === generation &&
    !row.close &&
    !row.placement &&
    !row.resumeRequestedAt &&
    row.queueCount === 0 &&
    row.session.state === "ready"
  );
}

function readyRuntime(workspace: Tables["workspaces"]["$inferSelect"] | undefined) {
  if (workspace?.state !== "ready" || workspace.purgeRequestedAt || workspace.terminalAt) return;
  const runtime = workspace.runtimeRegistration;
  if (runtime && !runtime.endedAt && parallel(runtime.producer)) return runtime;
}

// Queue count stays positive through execution, finalization and input cleanup.
// Hold the session lock until the suspension commits so a racing submit either
// protects its slot or waits for a new binding.
export async function yieldIdleSlot(
  context: DatabaseContext,
  tx: Transaction,
  available: Tables["managedCapacity"]["$inferSelect"][],
  workspaces: Tables["workspaces"]["$inferSelect"][],
  waiting: Session,
) {
  if (!waiting.queueCount && !waiting.resumeRequestedAt) return false;
  const writer = sessionWriter(context);
  let idle: Session | undefined;
  for (const { workspaceId, record } of available) {
    const runtime = readyRuntime(workspaces.find((w) => w.id === workspaceId));
    if (!runtime) continue;
    for (const slot of record.sessions.filter((s) => !s.stoppedAt)) {
      const row = await writer.read(tx, { principalId: record.principalId, sessionId: slot.sessionId });
      if (row.session.reasonCode === "yielding_slot") return true;
      if (!canYield(row, workspaceId, runtime.incarnationId, slot.generation)) continue;
      if (!idle || row.session.updatedAt < idle.session.updatedAt) idle = row;
    }
  }
  if (!idle) return false;
  await writer.update(tx, idle, idle.session.revision, "suspended", "yielding_slot");
  return true;
}

// Keep the binding until removal is confirmed. A restart can retry the same
// revocation without ever giving a second process the slot.
export async function detachIdleSession(context: DatabaseContext, tx: Transaction, row: Session) {
  const { tables } = context;
  if (!row.binding) return false;
  // Lease admission locks the workspace before checking session authority.
  // Wait for any admission that read the binding before suspension.
  await tx
    .select({ id: tables.workspaces.id })
    .from(tables.workspaces)
    .where(eq(tables.workspaces.id, row.binding.workspaceId))
    .for("update");
  const leases = await tx
    .select()
    .from(tables.workspaceLeases)
    .where(pendingWorkspaceLeases(tables, row.binding.workspaceId));
  if (leases.some((lease) => lease.managedAuthority?.sessionId === row.sessionId)) return false;
  const writer = sessionWriter(context);
  await tx
    .update(tables.managedSessions)
    .set({ binding: null, bindingRevision: row.bindingRevision + 1 })
    .where(writer.where(row));
  await writer.update(tx, row, row.session.revision, "suspended", null);
  return true;
}
