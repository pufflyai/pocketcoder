import { managed } from "@pstdio/pocketcoder-contracts";
import type { ManagedBinding, ManagedSessionIdentity } from "@pstdio/pocketcoder-runtime-contracts";
import { and, eq, sql } from "drizzle-orm";
import type { DatabaseContext, QueryContext } from "../../database/context";

// The compute a session owns alone: every workspace the placement owner created for it (found by
// its metadata, so a close that lands before the placement record still sees it) and its bound
// workspace, unless another session still runs there. Close must stop all of them.
export async function ownedWorkspaces(
  context: DatabaseContext,
  tx: QueryContext,
  id: ManagedSessionIdentity,
  binding: ManagedBinding | null,
) {
  const { workspaces, managedCapacity } = context.tables;
  const placed = await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(
      and(
        eq(workspaces.principalId, id.principalId),
        sql`${workspaces.metadata}->>${managed.MANAGED_SESSION_METADATA} = ${id.sessionId}`,
      ),
    );
  const owned = new Set(placed.map((row) => row.id));
  if (binding) owned.add(binding.workspaceId);
  const capacity = await tx.select().from(managedCapacity);
  const shared = (workspaceId: string) =>
    capacity.some(
      (row) =>
        row.workspaceId === workspaceId &&
        row.record.sessions.some((s) => s.sessionId !== id.sessionId && !s.stoppedAt),
    );
  return [...owned].filter((workspaceId) => !shared(workspaceId));
}

// Every workspace a session ever used, for purge: the ones created for it, every shared workspace
// it was placed on, and the ones its saved files came from. `sharedWith` counts other sessions
// still placed there.
export async function everyWorkspace(
  context: DatabaseContext,
  tx: QueryContext,
  id: ManagedSessionIdentity,
  binding: ManagedBinding | null,
) {
  const { workspaces, managedCapacity, managedRecoveryPoints: points } = context.tables;
  const created = await tx
    .select({ workspaceId: workspaces.id })
    .from(workspaces)
    .where(
      and(
        eq(workspaces.principalId, id.principalId),
        sql`${workspaces.metadata}->>${managed.MANAGED_SESSION_METADATA} = ${id.sessionId}`,
      ),
    );
  const saved = await tx
    .select({ workspaceId: points.workspaceId })
    .from(points)
    .where(and(eq(points.principalId, id.principalId), eq(points.sessionId, id.sessionId)));
  const capacity = await tx.select().from(managedCapacity);
  const placed = capacity.filter(
    (row) => row.record.principalId === id.principalId && row.record.sessions.some((s) => s.sessionId === id.sessionId),
  );
  const ids = new Set([...created, ...saved, ...placed].map((row) => row.workspaceId));
  if (binding) ids.add(binding.workspaceId);
  return [...ids].map((workspaceId) => ({
    workspaceId,
    sharedWith:
      capacity
        .find((row) => row.workspaceId === workspaceId)
        ?.record.sessions.filter((s) => s.sessionId !== id.sessionId && !s.stoppedAt).length ?? 0,
  }));
}
