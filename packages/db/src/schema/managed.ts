import type { managed } from "@pstdio/pocketcoder-contracts";
import type {
  ManagedBinding,
  ManagedCancelRecord,
  ManagedCapacityRecord,
  ManagedPlacementIntent,
  ManagedPurgeRecord,
} from "@pstdio/pocketcoder-runtime-contracts";
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  type PgTableFn,
  pgTable,
  primaryKey,
  text,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import type { createAccessTables } from "./access";
import { timestamptz } from "./columns";

export function createManagedTables(
  table: PgTableFn<string | undefined> = pgTable,
  { principals }: ReturnType<typeof createAccessTables>,
) {
  const managedIssuers = table(
    "managed_issuers",
    {
      principalId: uuid("principal_id")
        .notNull()
        .references(() => principals.id),
      name: text("name").notNull(),
      config: jsonb("config").$type<managed.SessionIssuer>().notNull(),
    },
    (row) => [primaryKey({ columns: [row.principalId, row.name] })],
  );
  const managedProfiles = table(
    "managed_profiles",
    {
      principalId: uuid("principal_id")
        .notNull()
        .references(() => principals.id),
      name: text("name").notNull(),
      template: text("template_name").notNull(),
      templateVersion: text("template_version"),
      issuer: text("issuer"),
      placement: text("placement").$type<"exclusive" | "shared">().notNull(),
      workspacesPerOwner: integer("workspaces_per_owner").notNull(),
      sessionsPerWorkspace: integer("sessions_per_workspace").notNull(),
      dispatchDeadlineSeconds: integer("dispatch_deadline_seconds").notNull(),
      idleSeconds: integer("idle_seconds"),
      disabled: boolean("disabled").notNull().default(false),
      updatedAt: timestamptz("updated_at").notNull(),
    },
    (row) => [primaryKey({ columns: [row.principalId, row.name] })],
  );
  const managedSessions = table(
    "managed_sessions",
    {
      principalId: uuid("principal_id")
        .notNull()
        .references(() => principals.id),
      sessionId: uuid("session_id").notNull(),
      conversationId: uuid("conversation_id").notNull(),
      session: jsonb("session").$type<managed.Session>().notNull(),
      binding: jsonb("binding").$type<ManagedBinding>(),
      bindingRevision: integer("binding_revision").notNull().default(0),
      lastGeneration: integer("last_generation").notNull().default(0),
      nextSequence: bigint("next_sequence", { mode: "number" }).notNull().default(1),
      nextRequestSequence: bigint("next_request_sequence", { mode: "number" }).notNull().default(1),
      queueCount: integer("queue_count").notNull().default(0),
      queueBytes: bigint("queue_bytes", { mode: "number" }).notNull().default(0),
      // Close is persisted once; retries return the same receipt.
      close: jsonb("close").$type<ManagedCancelRecord>(),
      cancel: jsonb("cancel").$type<ManagedCancelRecord>(),
      // Purge is persisted once after close; the row stays as a tombstone so the ID cannot return.
      purge: jsonb("purge").$type<ManagedPurgeRecord>(),
      // The placement owner records the workspace it created before binding, so a restart reuses it.
      placement: jsonb("placement").$type<ManagedPlacementIntent>(),
      resumeRequestedAt: timestamptz("resume_requested_at"),
    },
    (row) => [primaryKey({ columns: [row.principalId, row.sessionId] })],
  );
  const managedObservations = table(
    "managed_observations",
    {
      principalId: uuid("principal_id")
        .notNull()
        .references(() => principals.id),
      sessionId: uuid("session_id").notNull(),
      sequence: bigint("sequence", { mode: "number" }).notNull(),
      event: jsonb("event").$type<managed.RuntimeEvent>().notNull(),
    },
    (row) => [primaryKey({ columns: [row.principalId, row.sessionId, row.sequence] })],
  );
  const managedCapacity = table("managed_capacity", {
    workspaceId: uuid("workspace_id").primaryKey(),
    record: jsonb("record").$type<ManagedCapacityRecord>().notNull(),
  });
  // A session's saved files after a completed turn. A point is granted when its request is sent,
  // uploaded by the producer, and committed with the completed outcome. Uncommitted and retired
  // points are swept with their archives.
  const managedRecoveryPoints = table(
    "managed_recovery_points",
    {
      id: uuid("id").primaryKey(),
      principalId: uuid("principal_id")
        .notNull()
        .references(() => principals.id),
      sessionId: uuid("session_id").notNull(),
      requestId: uuid("request_id").notNull(),
      turnId: uuid("turn_id").notNull(),
      workspaceId: uuid("workspace_id").notNull(),
      generation: integer("generation").notNull(),
      templateDigest: text("template_digest").notNull(),
      state: text("state").$type<"granted" | "uploaded" | "committed" | "retired">().notNull(),
      grantDigest: text("grant_digest").notNull(),
      grantExpiresAt: timestamptz("grant_expires_at").notNull(),
      archiveName: text("archive_name"),
      archiveDigest: text("archive_digest"),
      archiveBytes: bigint("archive_bytes", { mode: "number" }),
      inputIds: jsonb("input_ids").$type<string[]>().notNull().default([]),
      createdAt: timestamptz("created_at").notNull(),
      committedAt: timestamptz("committed_at"),
    },
    (row) => [
      unique("managed_recovery_points_request").on(row.principalId, row.sessionId, row.requestId),
      index("managed_recovery_points_session").on(row.principalId, row.sessionId, row.state),
    ],
  );
  return {
    managedRecoveryPoints,
    managedIssuers,
    managedProfiles,
    managedSessions,
    managedObservations,
    managedCapacity,
  };
}
