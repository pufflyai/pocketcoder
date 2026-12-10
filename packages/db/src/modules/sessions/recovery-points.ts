import { randomUUID } from "node:crypto";
import type { ExecutionRecord, managed } from "@pstdio/pocketcoder-contracts";
import type { ManagedRecoveryPointStore } from "@pstdio/pocketcoder-runtime-contracts";
import { and, desc, eq, exists, gt, inArray, isNotNull, lt, or } from "drizzle-orm";
import { z } from "zod";
import type { DatabaseContext, Transaction } from "../../database/context";
import { operationAdapterCapabilities } from "../workspaces/execution-validation";

// The newest committed point and the one before it. Keeping the previous point means a restore
// still has a verified fallback while the newest archive is being read.
const RETAINED_POINTS = 2;
const PointId = z.uuid();

type Row = DatabaseContext["tables"]["managedRecoveryPoints"]["$inferSelect"];
const point = ({ state: _state, grantDigest: _digest, grantExpiresAt: _expires, createdAt: _created, ...row }: Row) =>
  row;

export function createManagedRecoveryPoints(context: DatabaseContext): ManagedRecoveryPointStore {
  const { db, tables } = context;
  const points = tables.managedRecoveryPoints;
  return {
    async grant(record, workspace, grantDigest, expiresAt, at) {
      const identity = record.conversationIdentity;
      if (!identity || !operationAdapterCapabilities(workspace, record.acceptance).includes("recovery-points"))
        return null;
      const principalId = record.acceptance.callerPrincipalId;
      const [session] = await db
        .select({ binding: tables.managedSessions.binding })
        .from(tables.managedSessions)
        .where(
          and(
            eq(tables.managedSessions.principalId, principalId),
            eq(tables.managedSessions.sessionId, identity.conversation_id),
          ),
        );
      if (session?.binding?.workspaceId !== workspace.id) return null;
      // A resend renews the grant of a point that has not been uploaded yet.
      const [row] = await db
        .insert(points)
        .values({
          id: randomUUID(),
          principalId,
          sessionId: identity.conversation_id,
          requestId: identity.request_id,
          turnId: identity.turn_id,
          workspaceId: workspace.id,
          generation: session.binding.generation,
          templateDigest: record.acceptance.templateDigest,
          state: "granted",
          grantDigest,
          grantExpiresAt: expiresAt,
          createdAt: at,
        })
        .onConflictDoUpdate({
          target: [points.principalId, points.sessionId, points.requestId],
          set: { grantDigest, grantExpiresAt: expiresAt },
          setWhere: eq(points.state, "granted"),
        })
        .returning({ id: points.id, generation: points.generation });
      return row ?? null;
    },
    async claimUpload(id, grantDigest, at) {
      // Consuming the grant makes it single-use; the row keeps its expiry for the sweep.
      const [row] = await db
        .update(points)
        .set({ grantDigest: "consumed" })
        .where(
          and(
            eq(points.id, id),
            eq(points.state, "granted"),
            eq(points.grantDigest, grantDigest),
            gt(points.grantExpiresAt, at),
          ),
        )
        .returning();
      return row ? point(row) : null;
    },
    async uploaded(id, archive) {
      const [row] = await db
        .update(points)
        .set({
          state: "uploaded",
          archiveName: archive.name,
          archiveDigest: archive.digest,
          archiveBytes: archive.bytes,
        })
        .where(and(eq(points.id, id), eq(points.state, "granted"), eq(points.grantDigest, "consumed")))
        .returning({ id: points.id });
      return row !== undefined;
    },
    async grantRestore(id, grantDigest, expiresAt) {
      await db
        .update(points)
        .set({ grantDigest, grantExpiresAt: expiresAt })
        .where(and(eq(points.id, id), eq(points.state, "committed")));
    },
    async claimRestore(id, grantDigest, at) {
      const [row] = await db
        .update(points)
        .set({ grantDigest: "consumed" })
        .where(
          and(
            eq(points.id, id),
            eq(points.state, "committed"),
            eq(points.grantDigest, grantDigest),
            gt(points.grantExpiresAt, at),
          ),
        )
        .returning();
      return row ? point(row) : null;
    },
    async latest(principalId, sessionId) {
      const [row] = await db
        .select()
        .from(points)
        .where(and(eq(points.principalId, principalId), eq(points.sessionId, sessionId), eq(points.state, "committed")))
        .orderBy(desc(points.committedAt), desc(points.createdAt))
        .limit(1);
      return row ? point(row) : null;
    },
    async sweep(at) {
      const sessions = tables.managedSessions;
      const closed = db
        .select({ sessionId: sessions.sessionId })
        .from(sessions)
        .where(
          and(
            eq(sessions.principalId, points.principalId),
            eq(sessions.sessionId, points.sessionId),
            isNotNull(sessions.close),
          ),
        );
      // Claim the rows before returning their archive names. Settlement can only commit an uploaded point.
      return db
        .update(points)
        .set({ state: "retired" })
        .where(
          or(
            eq(points.state, "retired"),
            and(inArray(points.state, ["granted", "uploaded"]), lt(points.grantExpiresAt, at)),
            // A closed session never resumes. Checking here also covers a turn that commits after close.
            exists(closed),
          ),
        )
        .returning({ id: points.id, archiveName: points.archiveName });
    },
    async forget(ids) {
      if (ids.length) await db.delete(points).where(and(inArray(points.id, ids), eq(points.state, "retired")));
    },
    async known(ids) {
      if (!ids.length) return [];
      const rows = await db.select({ id: points.id }).from(points).where(inArray(points.id, ids));
      return rows.map((row) => row.id);
    },
  };
}

// Runs in the transaction that settles a managed request, so a turn and its saved files become
// authoritative together. Only an uploaded archive with the digest the producer reported commits.
export async function commitRecoveryPoint(
  context: DatabaseContext,
  tx: Transaction,
  request: managed.Request,
  record: ExecutionRecord,
  principalId: string,
  at: Date,
  retainInputs: boolean,
) {
  if (request.state !== "terminal" || request.outcome !== "completed") return;
  const outcome = record.outcome as { recoveryPoint?: { id?: unknown; archiveDigest?: unknown } } | null;
  const reported = outcome?.recoveryPoint;
  const reportedId = PointId.safeParse(reported?.id);
  if (!reportedId.success || typeof reported?.archiveDigest !== "string") return;
  const points = context.tables.managedRecoveryPoints;
  const [committed] = await tx
    .update(points)
    .set({
      state: "committed",
      committedAt: at,
      inputIds: retainInputs ? record.acceptance.inputs.objects.map((object) => object.fileId) : [],
    })
    .where(
      and(
        eq(points.id, reportedId.data),
        eq(points.principalId, principalId),
        eq(points.sessionId, request.sessionId),
        eq(points.requestId, request.requestId),
        eq(points.state, "uploaded"),
        eq(points.archiveDigest, reported.archiveDigest),
      ),
    )
    .returning({ id: points.id });
  if (!committed) return;
  const older = await tx
    .select({ id: points.id })
    .from(points)
    .where(
      and(eq(points.principalId, principalId), eq(points.sessionId, request.sessionId), eq(points.state, "committed")),
    )
    .orderBy(desc(points.committedAt), desc(points.createdAt))
    .offset(RETAINED_POINTS);
  if (older.length)
    await tx
      .update(points)
      .set({ state: "retired" })
      .where(
        inArray(
          points.id,
          older.map((row) => row.id),
        ),
      );
}
