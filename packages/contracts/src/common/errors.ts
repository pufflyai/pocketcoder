import { z } from "zod";

// Stable error codes shared by the REST API, relay, and CLI. The error
// envelope is the only error shape callers ever see; provider errors, SQL
// errors, and stack traces never appear in responses.

export const ERROR_CODES = {
  "auth.invalid_key": 401,
  "auth.missing_scope": 403,
  "auth.disabled_principal": 403,
  "principal.not_found": 404,
  "principal.name_conflict": 409,
  "key.not_found": 404,
  "request.body_too_large": 413,
  "request.not_found": 404,
  "validation.invalid": 400,
  "idempotency.conflict": 409,
  "capacity.queue_full": 429,
  "capacity.waiters_full": 429,
  "template.not_found": 404,
  "template.version_not_found": 404,
  "template.version_immutable": 409,
  "template.not_authorized": 403,
  "template.provider_unsupported": 409,
  "workspace.not_found": 404,
  "workspace.external_id_conflict": 409,
  "workspace.not_ready": 409,
  "workspace.terminal": 410,
  "workspace.disconnected": 503,
  "terminal.not_declared": 422,
  "terminal.session_limit": 409,
  "terminal.session_not_found": 404,
  "terminal.session_closed": 409,
  "terminal.protocol_unsupported": 426,
  "workspace.persistence_not_enabled": 409,
  "workspace.preserving": 409,
  "checkpoint.not_found": 404,
  "checkpoint.unsupported": 409,
  "artifact.not_found": 404,
  "artifact.workspace_active": 409,
  "artifact.too_large": 413,
  "checkpoint.not_ready": 409,
  "checkpoint.none_ready": 409,
  "checkpoint.corrupt": 409,
  "checkpoint.quota_exceeded": 413,
  "checkpoint.in_use": 409,
  "restore.template_not_authorized": 403,
  "restore.image_unavailable": 409,
  "restore.incompatible": 409,
  "resume.unsupported": 409,
  "conversation.not_found": 404,
  "conversation.expired": 410,
  "conversation.deleted": 410,
  "operation.conflict": 409,
  "operation.unsupported": 409,
  "source.not_allowed": 422,
  "source.invalid_revision": 422,
  "secret.unavailable": 503,
  "secret.not_found": 404,
  "storage.capacity_exhausted": 507,
  "relay.body_too_large": 413,
  "relay.route_not_allowed": 422,
  "relay.streaming_unsupported": 409,
  "relay.deadline_exceeded": 504,
  "relay.upstream_error": 502,
  "agent.interrupt_unsupported": 409,
  "attachment.invalid": 400,
  "attachment.too_large": 413,
  "attachment.not_found": 404,
  "attachment.conflict": 409,
  "attachment.unsupported": 409,
  "attachment.interrupted": 503,
  "maintenance.active": 503,
  "maintenance.timeout": 503,
  "backup.failed": 409,
  "journal.pending": 503,
  "account.purged": 409,
  "account.purge_pending": 503,
  "recovery.required": 503,
  "recovery.failed": 409,
  "session.not_found": 404,
  "session.closed": 409,
  "profile.not_found": 404,
  "budget.not_found": 404,
  "budget.exhausted": 429,
  "budget.conflict": 409,
  "revision.stale": 412,
  "events.cursor_invalid": 400,
  "events.cursor_expired": 410,
  "runtime.unavailable": 503,
  // An attached session's tool calls. See docs/api.md#attach-a-session-to-a-workspace.
  "target.detached": 409,
  "target.lease_ended": 401,
  "target.gone": 410,
  "internal.error": 500,
} as const;

export type ErrorCode = keyof typeof ERROR_CODES;

const errorCodes = Object.keys(ERROR_CODES) as [ErrorCode, ...ErrorCode[]];

export const ErrorEnvelopeSchema = z.object({
  error: z.object({
    code: z.enum(errorCodes),
    message: z.string().min(1),
    request_id: z.string().min(1),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
});

export type ErrorEnvelope = z.infer<typeof ErrorEnvelopeSchema>;

export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.status = ERROR_CODES[code];
    this.details = details;
  }
}

export function errorEnvelope(
  code: ErrorCode,
  message: string,
  requestId: string,
  details?: Record<string, unknown>,
): ErrorEnvelope {
  return { error: { code, message, request_id: requestId, ...(details ? { details } : {}) } };
}
