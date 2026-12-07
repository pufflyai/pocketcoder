import { z } from "zod";

// An agent session on one controller can work in a workspace of another controller, such as a
// Rivet Pi session in an E2B dev machine. The workspace's controller issues a short-lived lease
// for one agent session and one workspace generation. The agent's controller holds the lease and
// forwards the agent's tool calls with it. Neither workspace ever sees the lease.

export const ATTACH_LEASE_SECONDS = { min: 30, default: 900, max: 3600 } as const;
// Bounds one forwarded call, so a stuck command cannot hold a request open forever.
export const ATTACH_EXEC_MAX_MS = 10 * 60_000;
export const ATTACH_FILE_MAX_BYTES = 8 * 1024 * 1024;

const SessionName = z.string().min(1).max(128);
const AbsolutePath = z.string().startsWith("/").max(4096);

export const AttachLeaseCreateSchema = z.strictObject({
  session: SessionName,
  ttlSeconds: z.number().int().min(ATTACH_LEASE_SECONDS.min).max(ATTACH_LEASE_SECONDS.max).optional(),
});

export const AttachLeaseSchema = z.strictObject({
  id: z.uuid(),
  workspaceId: z.uuid(),
  // The workspace generation. A replacement machine has another one and needs a new lease.
  incarnationId: z.string(),
  session: SessionName,
  root: AbsolutePath,
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  revokedAt: z.iso.datetime().nullable(),
  // "ended" means the workspace was stopped, replaced or purged.
  state: z.enum(["active", "expired", "revoked", "ended"]),
});
export type AttachLease = z.infer<typeof AttachLeaseSchema>;

// The token is returned once, when the lease is created.
export const IssuedAttachLeaseSchema = AttachLeaseSchema.extend({ token: z.string() });
export type IssuedAttachLease = z.infer<typeof IssuedAttachLeaseSchema>;

export const AttachOperationSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("describe") }),
  z.strictObject({ op: z.literal("release") }),
  z.strictObject({
    op: z.literal("exec"),
    command: z.string().min(1).max(65_536),
    cwd: AbsolutePath,
    env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string()).optional(),
    timeoutMs: z.number().int().positive().max(ATTACH_EXEC_MAX_MS).optional(),
  }),
  z.strictObject({ op: z.literal("read"), path: AbsolutePath }),
  z.strictObject({ op: z.literal("write"), path: AbsolutePath, contentBase64: z.base64() }),
]);
export type AttachOperation = z.infer<typeof AttachOperationSchema>;

export const AttachRequestSchema = z.strictObject({ session: SessionName, operation: AttachOperationSchema });
export type AttachRequest = z.infer<typeof AttachRequestSchema>;

// What `describe` returns: the target a lease reaches.
export const AttachTargetSchema = z.strictObject({
  leaseId: z.uuid(),
  workspaceId: z.uuid(),
  incarnationId: z.string(),
  root: AbsolutePath,
  expiresAt: z.iso.datetime(),
});
export type AttachTarget = z.infer<typeof AttachTargetSchema>;

export const AttachExecResultSchema = z.strictObject({
  // Null when the command timed out.
  exitCode: z.number().int().nullable(),
  timedOut: z.boolean(),
  stdout: z.string(),
  stderr: z.string(),
});
export type AttachExecResult = z.infer<typeof AttachExecResultSchema>;

export const AttachReadResultSchema = z.strictObject({ contentBase64: z.base64() });

// --- The agent controller's side ---

export const SessionTargetAttachSchema = z.strictObject({
  // A target controller the operator named in POCKETCODER_ATTACH_TARGETS.
  controller: z.string().min(1).max(64),
  workspaceId: z.uuid(),
  lease: z.string().min(1).max(512),
});

export const SessionTargetSchema = z.strictObject({
  controller: z.string(),
  workspaceId: z.uuid(),
  incarnationId: z.string(),
  root: AbsolutePath,
  leaseId: z.uuid(),
  expiresAt: z.iso.datetime(),
  attachedAt: z.iso.datetime(),
});
export type SessionTarget = z.infer<typeof SessionTargetSchema>;

export const SessionTargetViewSchema = z.strictObject({ target: SessionTargetSchema.nullable() });
export type SessionTargetView = z.infer<typeof SessionTargetViewSchema>;

// Sent with a managed request whose session is attached. The producer sends its tool calls to
// `url` with `token`, which works only for this session's turn on this workspace.
export const SessionTargetGrantSchema = z.strictObject({
  url: z.url(),
  token: z.string().min(32).max(1024),
  root: AbsolutePath,
});
export type SessionTargetGrant = z.infer<typeof SessionTargetGrantSchema>;

// The producer's call: the same operations as the lease holder's, minus the lease's own.
export const SessionTargetCallSchema = z.strictObject({
  operation: AttachOperationSchema.refine(({ op }) => op !== "release" && op !== "describe", {
    message: "Only exec, read and write reach a target.",
  }),
});
