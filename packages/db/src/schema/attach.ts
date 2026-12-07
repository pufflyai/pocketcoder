import { bytea, index, type PgTableFn, pgTable, primaryKey, text, uuid } from "drizzle-orm/pg-core";
import type { createAccessTables } from "./access";
import { timestamptz } from "./columns";

export function createAttachTables(
  table: PgTableFn<string | undefined> = pgTable,
  { principals }: ReturnType<typeof createAccessTables>,
) {
  // Leases this controller issued for its workspaces. Rows stay after the workspace ends, so a
  // lease keeps its exact identity and can never reach another workspace or generation.
  const attachLeases = table(
    "attach_leases",
    {
      id: uuid("id").primaryKey(),
      workspaceId: uuid("workspace_id").notNull(),
      incarnationId: text("incarnation_id").notNull(),
      principalId: uuid("principal_id").notNull(),
      keyId: uuid("key_id").notNull(),
      session: text("session").notNull(),
      root: text("root").notNull(),
      secretDigest: bytea("secret_digest").$type<Uint8Array>().notNull(),
      createdAt: timestamptz("created_at").notNull(),
      expiresAt: timestamptz("expires_at").notNull(),
      revokedAt: timestamptz("revoked_at"),
    },
    (row) => [index("attach_leases_workspace").on(row.workspaceId)],
  );
  // The workspace on another controller that a managed session's tools work in. The lease stays
  // on this controller: no workspace ever receives it, and it expires within an hour.
  const managedSessionTargets = table(
    "managed_session_targets",
    {
      bindingId: uuid("binding_id").notNull(),
      principalId: uuid("principal_id")
        .notNull()
        .references(() => principals.id),
      sessionId: uuid("session_id").notNull(),
      controller: text("controller").notNull(),
      workspaceId: uuid("workspace_id").notNull(),
      incarnationId: text("incarnation_id").notNull(),
      root: text("root").notNull(),
      leaseId: uuid("lease_id").notNull(),
      lease: text("lease").notNull(),
      expiresAt: timestamptz("expires_at").notNull(),
      attachedAt: timestamptz("attached_at").notNull(),
    },
    (row) => [primaryKey({ columns: [row.principalId, row.sessionId] })],
  );
  return { attachLeases, managedSessionTargets };
}
