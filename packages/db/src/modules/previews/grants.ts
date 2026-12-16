import { hasScope, TERMINAL_STATES } from "@pstdio/pocketcoder-contracts";
import type { PreviewGrantStore } from "@pstdio/pocketcoder-runtime-contracts";
import { effectiveKeyScopes } from "@pstdio/pocketcoder-runtime-core";
import { and, eq, gt, inArray, isNull, notInArray, or } from "drizzle-orm";
import type { DatabaseContext } from "../../database/context";

export function createPreviewGrants({
  db,
  tables: { previewGrants: grants, workspaces, machineKeys, principals },
}: DatabaseContext): PreviewGrantStore {
  return {
    async create(grant) {
      const [row] = await db.insert(grants).values(grant).onConflictDoNothing().returning();
      return row ?? null;
    },
    async activeIds(ids, now) {
      const rows = await db
        .select({ id: grants.id, keyScopes: machineKeys.scopes, principalScopes: principals.scopes })
        .from(grants)
        .innerJoin(workspaces, eq(grants.workspaceId, workspaces.id))
        .innerJoin(machineKeys, eq(grants.keyId, machineKeys.id))
        .innerJoin(principals, eq(machineKeys.principalId, principals.id))
        .where(
          and(
            inArray(grants.id, ids),
            isNull(machineKeys.revokedAt),
            or(isNull(machineKeys.expiresAt), gt(machineKeys.expiresAt, now)),
            isNull(principals.disabledAt),
            isNull(grants.revokedAt),
            gt(grants.expiresAt, now),
            isNull(workspaces.purgeRequestedAt),
            notInArray(workspaces.state, [...TERMINAL_STATES]),
          ),
        );
      return rows
        .filter(({ keyScopes, principalScopes }) =>
          hasScope(effectiveKeyScopes(principalScopes, keyScopes), "previews:open"),
        )
        .map(({ id }) => id);
    },
    async get(id) {
      const [row] = await db.select().from(grants).where(eq(grants.id, id));
      return row ?? null;
    },
    async renew(id, revision, expiresAt, now) {
      return db.transaction(async (tx) => {
        const [row] = await tx.select().from(grants).where(eq(grants.id, id)).for("update");
        // A request can wait behind another writer. Its earlier clock reading
        // must not revive a lease that expired while it waited for this lock.
        const at = new Date(Math.max(now.getTime(), Date.now()));
        if (
          !row ||
          row.accessRevision !== revision ||
          row.revokedAt ||
          row.expiresAt <= at ||
          row.ceilingAt <= at ||
          expiresAt > row.ceilingAt ||
          expiresAt < row.expiresAt
        )
          return null;
        const [updated] = await tx.update(grants).set({ expiresAt }).where(eq(grants.id, id)).returning();
        return updated ?? null;
      });
    },
    async revoke(id, now) {
      await db
        .update(grants)
        .set({ revokedAt: now })
        .where(and(eq(grants.id, id), isNull(grants.revokedAt)));
      const [row] = await db.select().from(grants).where(eq(grants.id, id));
      return row ?? null;
    },
  };
}
