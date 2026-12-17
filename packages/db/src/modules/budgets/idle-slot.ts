import { eq } from "drizzle-orm";
import type { DatabaseContext, Transaction } from "../../database/context";
import { pendingWorkspaceLeases } from "../secrets/lease-fence";
import { sessionWriter } from "../sessions/observations";
import { parallel } from "./capacity-capabilities";
import { idleSlotCandidate } from "./idle-slot-selection";

type Tables = DatabaseContext["tables"];
type Session = Tables["managedSessions"]["$inferSelect"];

function readyRuntime(workspace: Tables["workspaces"]["$inferSelect"] | undefined) {
  if (workspace?.state !== "ready" || workspace.purgeRequestedAt || workspace.terminalAt) return;
  const runtime = workspace.runtimeRegistration;
  const producer = runtime?.producer;
  if (!runtime || runtime.endedAt || !producer || !parallel(producer)) return;
  // A persistent agent can still be running after the request is terminal.
  const operation = runtime.template?.manifest.spec.operations.message;
  const adapter = operation && producer.adapters[operation.adapter];
  if (adapter?.capabilities.includes("process-per-turn") && adapter.capabilities.includes("history-seed"))
    return runtime;
}

export async function yieldIdleSlot(
  context: DatabaseContext,
  tx: Transaction,
  available: Tables["managedCapacity"]["$inferSelect"][],
  workspaces: Tables["workspaces"]["$inferSelect"][],
  waiting: Session,
  at: Date,
) {
  if (!waiting.queueCount && !waiting.resumeRequestedAt) return false;
  let idle: { row: Session; lastUse: string } | undefined;
  let pending = false;
  for (const capacity of available) {
    const runtime = readyRuntime(workspaces.find((w) => w.id === capacity.workspaceId));
    if (!runtime) continue;
    const candidate = await idleSlotCandidate(context, tx, capacity, runtime.incarnationId, at);
    if (candidate === "pending") pending = true;
    else if (candidate && (!idle || candidate.lastUse < idle.lastUse)) idle = candidate;
  }
  if (!idle) return pending;
  await sessionWriter(context).update(tx, idle.row, idle.row.session.revision, "suspended", "yielding_slot");
  return true;
}

// A pending issuer notice outlives the credential. Leave its row in revoking
// for the reconciler, but never let a still-valid credential outlive the slot.
export async function detachIdleSession(context: DatabaseContext, tx: Transaction, row: Session, at: Date) {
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
  const blocked = leases.some(
    (lease) =>
      lease.managedAuthority?.sessionId === row.sessionId &&
      (lease.state !== "revoking" || (lease.issuerExpiresAt ?? lease.requestExpiresAt) > at),
  );
  if (blocked) return false;
  const writer = sessionWriter(context);
  await tx
    .update(tables.managedSessions)
    .set({ binding: null, bindingRevision: row.bindingRevision + 1 })
    .where(writer.where(row));
  await writer.update(tx, row, row.session.revision, "suspended", null);
  return true;
}
