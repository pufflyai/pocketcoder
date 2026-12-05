import { eq } from "drizzle-orm";
import type { DatabaseContext, Transaction } from "../../database/context";
import { unavailable } from "../managed/authority-context";
import { sessionWriter } from "../sessions/observations";

export async function lockCapacityOwner(context: DatabaseContext, tx: Transaction, workspaceId: string) {
  const { managedCapacity, principals } = context.tables;
  const where = eq(managedCapacity.workspaceId, workspaceId);
  const [known] = await tx.select().from(managedCapacity).where(where);
  if (!known) return null;

  // Placement and dispatch already lock the principal and session before touching capacity.
  const principalId = known.record.principalId;
  // Session events can still take a foreign-key lock on the principal while we wait.
  const [principal] = await tx.select().from(principals).where(eq(principals.id, principalId)).for("no key update");
  if (!principal) throw unavailable();
  const [held] = await tx.select().from(managedCapacity).where(where);
  if (!held) return null;
  const writer = sessionWriter(context);
  for (const participant of [...held.record.sessions].sort((a, b) => a.sessionId.localeCompare(b.sessionId)))
    await writer.read(tx, { principalId, sessionId: participant.sessionId });
  const [locked] = await tx.select().from(managedCapacity).where(where).for("update");
  return locked?.record ?? null;
}
