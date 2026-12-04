import { ApiError, type OperationKind } from "@pstdio/pocketcoder-contracts";
import {
  OperationCapacityExceededError,
  type WorkspaceOperationPatch,
  type WorkspaceOperationRow,
} from "@pstdio/pocketcoder-runtime-contracts";
import { and, asc, count, eq, inArray, ne, sql } from "drizzle-orm";
import { type DatabaseContext, lock, type QueryContext } from "../../database/context";
import { requiredRow } from "../../database/required-row";

export function createOperations({
  db,
  journal,
  schema,
  tables: { workspaceOperations: operations, workspaceCheckpoints: checkpoints, workspaces },
}: DatabaseContext) {
  const incomplete = inArray(operations.state, ["pending", "running"]);
  async function journalOperation(tx: QueryContext, input: WorkspaceOperationRow) {
    const at = input.createdAt.toISOString();
    const { principalId } = input;
    if (input.kind === "purge" && input.workspaceId) {
      journal?.append({ kind: "workspace_purged", principalId, workspaceId: input.workspaceId, at });
      // A purge deletes every checkpoint of the workspace. After a database restore, the replay of
      // this and earlier releases deletes only the checkpoints the journal names, so name each one.
      const owned = await tx
        .select({ id: checkpoints.id })
        .from(checkpoints)
        .where(
          and(
            eq(checkpoints.workspaceId, input.workspaceId),
            eq(checkpoints.principalId, principalId),
            ne(checkpoints.state, "deleted"),
          ),
        );
      for (const { id } of owned) journal?.append({ kind: "checkpoint_deleted", principalId, checkpointId: id, at });
    }
    if (input.kind === "delete" && input.checkpointId)
      journal?.append({ kind: "checkpoint_deleted", principalId, checkpointId: input.checkpointId, at });
  }
  async function countIncomplete(tx: QueryContext = db) {
    const [row] = await tx.select({ n: count() }).from(operations).where(incomplete);
    return requiredRow(row).n;
  }
  async function admitIntent(tx: QueryContext, input: WorkspaceOperationRow) {
    if (input.workspaceId) {
      const [workspace] = await tx.select().from(workspaces).where(eq(workspaces.id, input.workspaceId)).for("update");
      if (workspace?.purgeRequestedAt && input.kind !== "purge")
        throw new ApiError("operation.conflict", "Workspace content is being purged.");
      if (input.kind === "purge")
        await tx
          .update(workspaces)
          .set({ purgeRequestedAt: workspace?.purgeRequestedAt ?? input.createdAt })
          .where(eq(workspaces.id, input.workspaceId));
    }
    if (input.kind === "delete" && input.checkpointId) {
      await tx
        .update(checkpoints)
        .set({ state: "deleting", updatedAt: input.createdAt })
        .where(and(eq(checkpoints.id, input.checkpointId), eq(checkpoints.principalId, input.principalId)));
    }
  }
  return {
    async insertOperation(input: WorkspaceOperationRow, options: { maxIncompleteOperations?: number } = {}) {
      return db.transaction(async (tx) => {
        await lock(tx, `${schema}:workspace-operations`, 7352);
        const [existing] = await tx
          .select()
          .from(operations)
          .where(
            and(
              eq(operations.principalId, input.principalId),
              eq(operations.kind, input.kind),
              eq(operations.idempotencyKey, input.idempotencyKey),
            ),
          );
        if (existing)
          return { operation: existing, created: false, conflict: existing.requestDigest !== input.requestDigest };
        await admitIntent(tx, input);
        if (
          options.maxIncompleteOperations !== undefined &&
          (await countIncomplete(tx)) >= options.maxIncompleteOperations
        )
          throw new OperationCapacityExceededError();
        // Journal first, so a restore repeats every purge or checkpoint deletion that was admitted.
        await journalOperation(tx, input);
        const [row] = await tx.insert(operations).values(input).returning();
        return { operation: requiredRow(row), created: true, conflict: false };
      });
    },
    async getOperation(id: string) {
      const [row] = await db.select().from(operations).where(eq(operations.id, id));
      return row ?? null;
    },
    async getOperationByIdempotency(principalId: string, kind: OperationKind, idempotencyKey: string) {
      const [row] = await db
        .select()
        .from(operations)
        .where(
          and(
            eq(operations.principalId, principalId),
            eq(operations.kind, kind),
            eq(operations.idempotencyKey, idempotencyKey),
          ),
        );
      return row ?? null;
    },
    async listIncompleteOperations() {
      return db.select().from(operations).where(incomplete).orderBy(asc(operations.createdAt));
    },
    async updateOperation(id: string, patch: WorkspaceOperationPatch, at: Date) {
      await db
        .update(operations)
        .set({ ...patch, updatedAt: at })
        .where(eq(operations.id, id));
    },
    async checkpointUsage(principalId: string | null) {
      const [row] = await db
        .select({ count: count(), logicalBytes: sql`coalesce(sum(${checkpoints.logicalBytes}),0)`.mapWith(Number) })
        .from(checkpoints)
        .where(
          and(
            inArray(checkpoints.state, ["ready", "deleting"]),
            principalId ? eq(checkpoints.principalId, principalId) : undefined,
          ),
        );
      return requiredRow(row);
    },
    countIncompleteOperations: () => countIncomplete(),
  };
}
