import type { AttachLeaseStore, SessionTargetStore } from "@pstdio/pocketcoder-runtime-contracts";
import { and, eq, isNull } from "drizzle-orm";
import type { DatabaseContext } from "../../database/context";

export function createAttachLeases({ db, tables: { attachLeases: leases } }: DatabaseContext): AttachLeaseStore {
  return {
    async create(lease) {
      const [row] = await db.insert(leases).values(lease).returning();
      if (!row) throw new Error("Attach lease was not stored.");
      return row;
    },
    async get(id) {
      const [row] = await db.select().from(leases).where(eq(leases.id, id));
      return row ?? null;
    },
    async revoke(id, now) {
      await db
        .update(leases)
        .set({ revokedAt: now })
        .where(and(eq(leases.id, id), isNull(leases.revokedAt)));
      const [row] = await db.select().from(leases).where(eq(leases.id, id));
      return row ?? null;
    },
  };
}

export function createSessionTargets({
  db,
  tables: { managedSessionTargets: targets, managedSessions: sessions },
}: DatabaseContext): SessionTargetStore {
  const where = (principalId: string, sessionId: string) =>
    and(eq(targets.principalId, principalId), eq(targets.sessionId, sessionId));
  return {
    put(target) {
      return db.transaction(async (tx) => {
        const [previous] = await tx.delete(targets).where(where(target.principalId, target.sessionId)).returning();
        await tx.insert(targets).values(target);
        return previous ?? null;
      });
    },
    async get(principalId, sessionId) {
      const [row] = await db.select().from(targets).where(where(principalId, sessionId));
      return row ?? null;
    },
    async current(principalId, sessionId) {
      const [row] = await db
        .select({ target: targets, binding: sessions.binding })
        .from(targets)
        .innerJoin(
          sessions,
          and(eq(sessions.principalId, targets.principalId), eq(sessions.sessionId, targets.sessionId)),
        )
        .where(and(where(principalId, sessionId), isNull(sessions.close)));
      return row?.binding ? { target: row.target, workspaceId: row.binding.workspaceId } : null;
    },
    async remove(principalId, sessionId) {
      const [row] = await db.delete(targets).where(where(principalId, sessionId)).returning();
      return row ?? null;
    },
  };
}
