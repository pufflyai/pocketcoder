import { z } from "zod";
import { CursorPageSchema } from "../common/pagination";
import { NETWORK_STATES } from "../network/network";
import {
  CONVERSATION_RESTORE_CAPABILITIES,
  ResolvedSourceSchema,
  SourceDescriptorSchema,
} from "../persistence/persistence";
import { GitTemplateRecipeItemSchema } from "../templates/git-recipe";
import { TemplateProviderSchema } from "../templates/provider-operations";
import { ProviderArtifactSchema } from "./provider-artifact";

// Workspace lifecycle. A workspace is one isolated coding-agent session
// created from a template snapshot. Terminal states never reopen.

export const WORKSPACE_STATES = [
  "queued",
  "provisioning",
  "connected",
  "ready",
  "pausing",
  "paused",
  "resuming",
  "preserving",
  "terminating",
  "succeeded",
  "failed",
  "canceled",
  "expired",
  "preserved",
] as const;

export type WorkspaceState = (typeof WORKSPACE_STATES)[number];

export const ACTIVE_WORKSPACE_STATES = [
  "provisioning",
  "connected",
  "ready",
  "pausing",
  "resuming",
  "preserving",
  "terminating",
] as const satisfies readonly WorkspaceState[];

export function isWorkspaceState(value: string): value is WorkspaceState {
  return WORKSPACE_STATES.some((state) => state === value);
}

export const TERMINAL_STATES: readonly WorkspaceState[] = ["succeeded", "failed", "canceled", "expired", "preserved"];

export function isTerminal(state: WorkspaceState): boolean {
  return TERMINAL_STATES.includes(state);
}

const TRANSITIONS: Record<WorkspaceState, readonly WorkspaceState[]> = {
  queued: ["provisioning", "canceled", "expired"],
  // provisioning -> queued is the bounded infrastructure-launch retry and is
  // only legal before a provider object exists (enforced by the scheduler).
  provisioning: ["connected", "queued", "terminating", "failed", "canceled", "expired"],
  connected: ["ready", "preserving", "terminating", "failed", "canceled", "expired"],
  ready: ["pausing", "preserving", "terminating", "succeeded", "failed", "canceled", "expired"],
  pausing: ["paused", "terminating"],
  paused: ["resuming", "terminating"],
  resuming: ["ready", "terminating"],
  preserving: ["terminating", "preserved", "failed"],
  terminating: ["succeeded", "failed", "canceled", "expired"],
  succeeded: [],
  failed: [],
  canceled: [],
  expired: [],
  preserved: [],
};

export function canTransition(from: WorkspaceState, to: WorkspaceState): boolean {
  return TRANSITIONS[from].includes(to);
}

export const ADMISSION_REASONS = [
  "admission_global_capacity",
  "admission_principal_capacity",
  "admission_template_capacity",
  "admission_policy_global_capacity",
  "admission_actor_capacity",
  "admission_denied",
  "admission_unavailable",
] as const;
export type AdmissionReason = (typeof ADMISSION_REASONS)[number];
export type AdmissionDecision =
  | boolean
  | {
      allowed: false;
      reason: Exclude<
        AdmissionReason,
        "admission_global_capacity" | "admission_principal_capacity" | "admission_template_capacity"
      >;
    };

export const REASON_CODES = [
  ...ADMISSION_REASONS,
  "child_exit_success",
  "child_exit_failure",
  "setup_failed",
  "bootstrap_failed",
  "registration_timeout",
  "health_failed",
  "child_crash",
  "provider_lost",
  "disconnect_timeout",
  "canceled_by_caller",
  "deadline_expired",
  "idle_expired",
  "queue_timeout",
  "launch_failed",
  "launch_refused",
  "preserve_requested",
  "preserved_by_policy",
  "checkpoint_created",
  "checkpoint_failed",
  "checkpoint_corrupt",
  "checkpoint_quota_exceeded",
  "checkpoint_storage_lost",
  "restore_requested",
  "restore_failed",
  "image_unavailable",
  "source_resolution_failed",
  "secret_resolution_failed",
  "operation_conflict",
  "network_policy_failed",
] as const;

export type ReasonCode = (typeof REASON_CODES)[number];

export const AGENT_STATES = ["unknown", "running", "stable"] as const;
export type AgentState = (typeof AGENT_STATES)[number];

// `requested` only confirms delivery of interrupt keys. Stable terminal input
// is a readiness observation; capable producers report a separate turn outcome.

// REST request/response schemas.

export const WorkspaceCreateRequestSchema = z.object({
  external_id: z.string().min(1).max(256),
  template: z.object({
    name: z.string().min(1).max(64),
    version: z.string().max(64).optional(),
  }),
  launch_input: z.record(z.string(), z.unknown()).optional(),
  source: SourceDescriptorSchema.optional(),
  metadata: z.record(z.string().max(64), z.string().max(512)).optional(),
});

export type WorkspaceCreateRequest = z.infer<typeof WorkspaceCreateRequestSchema>;

export const TemplateRefSchema = z.object({
  recipe: GitTemplateRecipeItemSchema.optional(),
  name: z.string(),
  version: z.string(),
  digest: z.string(),
});

export const WorkspaceResourceSchema = z.object({
  id: z.uuid(),
  external_id: z.string(),
  template: TemplateRefSchema,
  state: z.enum(WORKSPACE_STATES),
  reason_code: z.enum(REASON_CODES).nullable(),
  agent_state: z.enum(AGENT_STATES),
  change_cursor: z.number().int().nonnegative(),
  provider_kind: z.string().nullable(),
  provider_artifact: ProviderArtifactSchema.nullable(),
  provisioning_mode: z.enum(["cold", "warm"]).nullable(),
  network: z.object({ state: z.enum(NETWORK_STATES) }),
  health: z.record(z.string(), z.string()),
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
  connected_at: z.iso.datetime().nullable(),
  ready_at: z.iso.datetime().nullable(),
  deadline_at: z.iso.datetime(),
  lifetime: z.strictObject({ revision: z.number().int().positive(), ceilingAt: z.iso.datetime() }).optional(),
  terminal_at: z.iso.datetime().nullable(),
  metadata: z.record(z.string(), z.string()),
  origin_workspace_id: z.uuid().nullable(),
  restored_from_checkpoint_id: z.uuid().nullable(),
  source: SourceDescriptorSchema.extend({
    requested_revision: z.string(),
    resolved_commit: ResolvedSourceSchema.shape.resolved_commit.nullable(),
  })
    .omit({ revision: true })
    .nullable(),
  persistence: z.object({
    enabled: z.boolean(),
    conversation_restore: z.enum(CONVERSATION_RESTORE_CAPABILITIES),
    conversation_resume: z.object({
      status: z.enum(["supported", "unsupported", "unknown"]),
      reason: z.enum(["filesystem_only", "capability_unknown"]).nullable(),
    }),
    latest_checkpoint_id: z.uuid().nullable(),
  }),
  outputs: z.record(z.string(), z.unknown()),
  failure: z
    .object({
      reason_code: z.enum(REASON_CODES),
      log_tail: z.string(),
      log_tail_truncated: z.boolean(),
      last_log_seq: z.number().int().nonnegative().nullable(),
    })
    .nullable(),
});

export type WorkspaceResource = z.infer<typeof WorkspaceResourceSchema>;

export const WorkspacePageSchema = CursorPageSchema(WorkspaceResourceSchema);

export const WorkspaceListQuerySchema = z.object({
  external_id: z.string().optional(),
  state: z.enum(WORKSPACE_STATES).optional(),
  template: z.string().optional(),
  metadata: z.string().max(4096).optional(),
  created_after: z.iso.datetime().optional(),
  created_before: z.iso.datetime().optional(),
  limit: z.coerce.number().int().positive().max(200).default(50),
  cursor: z.string().optional(),
});

export const TemplateListItemSchema = z.object({
  kind: z.enum(["agent", "workload"]).optional(),
  recipe: GitTemplateRecipeItemSchema.optional(),
  name: z.string(),
  version: z.string(),
  digest: z.string(),
  description: z.string().optional(),
  status: z.enum(["active", "available", "retired"]),
  provider: TemplateProviderSchema,
});

export type TemplateListItem = z.infer<typeof TemplateListItemSchema>;

export const TemplateUsageKindSchema = z.enum(["session", "workload"]);
export type TemplateUsageKind = z.infer<typeof TemplateUsageKindSchema>;

const TemplateUsageSchema = z.object({
  id: z.uuid(),
  kind: TemplateUsageKindSchema,
  state: z.string(),
});
export type TemplateUsage = z.infer<typeof TemplateUsageSchema>;
export const TemplateUsagePageSchema = CursorPageSchema(TemplateUsageSchema);
