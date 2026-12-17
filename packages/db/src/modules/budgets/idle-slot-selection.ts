import { and, eq, inArray, sql } from "drizzle-orm";
import type { DatabaseContext, Transaction } from "../../database/context";

type Tables = DatabaseContext["tables"];
type Session = Tables["managedSessions"]["$inferSelect"];

function canYield(row: Session) {
  // Queue count stays positive through execution, finalization and input cleanup.
  return (
    !row.close && !row.placement && !row.resumeRequestedAt && row.queueCount === 0 && row.session.state === "ready"
  );
}

// The latest observation records request activity even when the session stays ready.
// Lock the participants so a racing submit either protects its slot or waits for a new binding.
export async function idleSlotCandidate(
  context: DatabaseContext,
  tx: Transaction,
  capacity: Tables["managedCapacity"]["$inferSelect"],
  incarnationId: string,
  at: Date,
) {
  const { managedSessions: sessions, managedObservations: events } = context.tables;
  const { principalId, sessions: slots } = capacity.record;
  const active = new Map(slots.filter((s) => !s.stoppedAt).map((s) => [s.sessionId, s.generation]));
  const rows = await tx
    .select({ row: sessions, lastUse: sql<string>`${events.event}->>'recordedAt'` })
    .from(sessions)
    .innerJoin(
      events,
      and(
        eq(events.principalId, sessions.principalId),
        eq(events.sessionId, sessions.sessionId),
        eq(events.sequence, sql`${sessions.nextSequence} - 1`),
      ),
    )
    .where(and(eq(sessions.principalId, principalId), inArray(sessions.sessionId, [...active.keys()])))
    .orderBy(sessions.sessionId)
    .for("update", { of: sessions });
  const bound = rows.filter(
    ({ row }) =>
      row.binding?.workspaceId === capacity.workspaceId &&
      row.binding.incarnationId === incarnationId &&
      row.binding.generation === active.get(row.sessionId),
  );
  // Give removal a chance to finish. A lost acknowledgement must not block other
  // workspaces or prevent trying a different slot on this one indefinitely.
  const pending = bound.some(
    ({ row }) =>
      row.session.reasonCode === "yielding_slot" && at.getTime() - Date.parse(row.session.updatedAt) < 30_000,
  );
  if (pending) return "pending" as const;
  return bound.filter(({ row }) => canYield(row)).sort((a, b) => a.lastUse.localeCompare(b.lastUse))[0];
}
