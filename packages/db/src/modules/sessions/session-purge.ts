import { randomUUID } from "node:crypto";
import { ApiError, type managed } from "@pstdio/pocketcoder-contracts";
import type {
  ManagedPurgeRecord,
  ManagedPurgeStore,
  ManagedSessionIdentity,
} from "@pstdio/pocketcoder-runtime-contracts";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { DatabaseContext, Transaction } from "../../database/context";
import { clearConversations } from "../conversations/retention";
import { deleteExportBytes } from "../outputs/retained-export-capacity";
import { lockStorageCapacity } from "../persistence/reservation-capacity";
import { sessionInputNamespace } from "./files";
import { sessionWriter } from "./observations";
import { removeRequestContent } from "./request-content";
import { everyWorkspace } from "./session-workspaces";
import { workAuthority } from "./work-authority";

function receipt(sessionId: string, purge: ManagedPurgeRecord): managed.PurgeReceipt {
  return { sessionId, state: purge.completedAt ? "completed" : "pending", ...purge };
}

// Removes everything the controller keeps for one session except its tombstone row.
export async function removeSessionContent(
  context: DatabaseContext,
  tx: Transaction,
  id: ManagedSessionIdentity,
  at: Date,
) {
  const {
    exportObjects,
    sessionInputs,
    conversations,
    managedObservations: observations,
    managedSessionTargets: targets,
  } = context.tables;
  const generated = and(eq(exportObjects.principalId, id.principalId), eq(exportObjects.sessionId, id.sessionId))!;
  await deleteExportBytes(context, tx, generated, at);
  await tx.delete(exportObjects).where(generated);
  await tx
    .delete(sessionInputs)
    .where(and(eq(sessionInputs.principalId, id.principalId), eq(sessionInputs.sessionId, id.sessionId)));
  const documents = tx
    .select({ id: conversations.id })
    .from(conversations)
    .where(and(eq(conversations.principalId, id.principalId), eq(conversations.conversationId, id.sessionId)));
  await clearConversations(context, tx, documents, "deleted", at);
  // A session without a stored conversation can still hold queued messages and events.
  await removeRequestContent(context, tx, id.principalId, id.sessionId);
  await tx
    .delete(observations)
    .where(and(eq(observations.principalId, id.principalId), eq(observations.sessionId, id.sessionId)));
  await tx.delete(targets).where(and(eq(targets.principalId, id.principalId), eq(targets.sessionId, id.sessionId)));
}

export function managedPurges(context: DatabaseContext): ManagedPurgeStore {
  const { db, tables, journal } = context;
  const { managedSessions: sessions, managedRecoveryPoints: points } = tables;
  const writer = sessionWriter(context);
  const authorize = workAuthority(context);

  async function save(tx: Transaction, id: ManagedSessionIdentity, purge: ManagedPurgeRecord) {
    await tx.update(sessions).set({ purge }).where(writer.where(id));
  }

  return {
    async accept(keyId, sessionId, at) {
      return db.transaction(async (tx) => {
        const { id, row } = await authorize(tx, keyId, sessionId, "sessions:write", true);
        if (row.purge) return receipt(sessionId, row.purge);
        if (!row.close) throw new ApiError("operation.conflict", "Close the session before purging it.");
        // The first receipt already names every workspace the purge will remove.
        const used = await everyWorkspace(context, tx, id, row.binding);
        const workspaces = used.map(({ workspaceId }) => ({ workspaceId, purgedAt: null }));
        const purge = { acceptedAt: at.toISOString(), completedAt: null, workspaces };
        await save(tx, id, purge);
        // A restored older database replays this record and purges the session again.
        journal?.append({ kind: "session_purged", ...id, at: purge.acceptedAt });
        return receipt(sessionId, purge);
      });
    },

    // Lists unfinished purges and records in each receipt every workspace it must remove.
    async pending() {
      const rows = await db
        .select({ principalId: sessions.principalId, sessionId: sessions.sessionId })
        .from(sessions)
        .where(and(isNotNull(sessions.purge), sql`${sessions.purge}->>'completedAt' IS NULL`));
      return Promise.all(
        rows.map((id) =>
          db.transaction(async (tx) => {
            const row = await writer.read(tx, id);
            const purge = row.purge as ManagedPurgeRecord;
            const used = await everyWorkspace(context, tx, id, row.binding);
            const workspaces = used.map(({ workspaceId }) => ({
              workspaceId,
              purgedAt: purge.workspaces.find((w) => w.workspaceId === workspaceId)?.purgedAt ?? null,
            }));
            if (workspaces.length !== purge.workspaces.length) await save(tx, id, { ...purge, workspaces });
            return {
              id,
              closed: Boolean(row.close?.completedAt),
              workspaces: used.map((w, i) => ({ ...w, purgedAt: workspaces[i]?.purgedAt ?? null })),
              inputOwnerId: sessionInputNamespace(id.principalId, id.sessionId),
            };
          }),
        ),
      );
    },

    async workspacePurged(id, workspaceId, at) {
      await db.transaction(async (tx) => {
        const purge = (await writer.read(tx, id)).purge as ManagedPurgeRecord;
        const workspaces = purge.workspaces.map((w) =>
          w.workspaceId === workspaceId ? { workspaceId, purgedAt: w.purgedAt ?? at.toISOString() } : w,
        );
        await save(tx, id, { ...purge, workspaces });
      });
    },

    async finish(id, at) {
      return db.transaction(async (tx) => {
        // Close uses the same storage lock and may run again while the purge is finishing.
        await lockStorageCapacity(context, tx);
        const purge = (await writer.read(tx, id)).purge as ManagedPurgeRecord;
        if (purge.completedAt) return true;
        // Closed sessions' saved files are swept with their archives; wait until they are gone.
        const [point] = await tx
          .select({ id: points.id })
          .from(points)
          .where(and(eq(points.principalId, id.principalId), eq(points.sessionId, id.sessionId)))
          .limit(1);
        if (point) return false;
        await removeSessionContent(context, tx, id, at);
        await save(tx, id, { ...purge, completedAt: at.toISOString() });
        return true;
      });
    },
  };
}

// Reapplies a purge to a restored older database before access reopens: the session is closed,
// its content is removed, and its purge is pending again so the controller removes its compute
// and saved files once more.
export async function replaySessionPurge(context: DatabaseContext, id: ManagedSessionIdentity, at: Date) {
  const writer = sessionWriter(context);
  await context.db.transaction(async (tx) => {
    await lockStorageCapacity(context, tx);
    const [row] = await tx.select().from(context.tables.managedSessions).where(writer.where(id)).for("update");
    if (!row) return;
    const stamp = at.toISOString();
    await tx
      .update(context.tables.managedSessions)
      .set({
        session: { ...row.session, state: "closed", reasonCode: "closed_by_caller", updatedAt: stamp },
        close: row.close ?? { cancelId: randomUUID(), scope: "session", acceptedAt: stamp, completedAt: null },
        purge: row.purge ?? { acceptedAt: stamp, completedAt: null, workspaces: [] },
        resumeRequestedAt: null,
      })
      .where(writer.where(id));
    await removeSessionContent(context, tx, id, at);
  });
}
