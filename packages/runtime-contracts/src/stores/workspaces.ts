import type {
  AdmissionReason,
  AgentState,
  ConversationRestoreCapability,
  FiniteProcessFact,
  InstalledWorkload,
  LaunchMode,
  NetworkState,
  ReasonCode,
  ResolvedSource,
  SourceDescriptor,
  TemplateSnapshot,
  WaitingRuntimeSpec,
  WorkloadTemplateSnapshot,
  WorkspaceState,
} from "@pstdio/pocketcoder-contracts";

export interface WorkspaceRuntimeRegistration {
  incarnationId: string;
  containerIdentity: string;
  profile: WaitingRuntimeSpec["profile"];
  producer: InstalledWorkload | null;
  template?: WorkloadTemplateSnapshot;
  readyAt?: string;
  endedAt?: string;
}

export interface WorkspaceRow {
  runtimeRegistration: WorkspaceRuntimeRegistration | null;
  finiteProcess: FiniteProcessFact | null;
  processExecution: import("@pstdio/pocketcoder-contracts").ExecutionRecord | null;
  id: string;
  principalId: string;
  externalId: string;
  idempotencyKey: string;
  requestDigest: string;
  templateId: string;
  templateName: string;
  templateVersion: string;
  templateDigest: string;
  templateSnapshot: TemplateSnapshot;
  state: WorkspaceState;
  reasonCode: ReasonCode | null;
  agentState: AgentState;
  networkState: NetworkState;
  networkEventSeq: number;
  changeSeq: number;
  failureLogTail: string | null;
  failureLogTailTruncated: boolean;
  failureLastLogSeq: number | null;
  // Desired terminal state while `terminating` (e.g. canceled vs expired).
  terminalIntent: WorkspaceState | null;
  launchInput: Record<string, unknown> | null;
  providerKind: string | null;
  providerRef: Record<string, unknown> | null;
  provisioningMode: "cold" | "warm" | null;
  registrationDigest: Uint8Array | null;
  registrationExpiresAt: Date | null;
  reconnectDigest: Uint8Array | null;
  connectionEpoch: number;
  connectedAt: Date | null;
  disconnectedAt: Date | null;
  readyAt: Date | null;
  lastActivityAt: Date | null;
  launchAttempts: number;
  health: Record<string, string>;
  metadata: Record<string, string>;
  lifetime?: import("@pstdio/pocketcoder-contracts").WorkspaceLifetime | null;
  deadlineAt: Date;
  createdAt: Date;
  updatedAt: Date;
  terminalAt: Date | null;
  purgeRequestedAt: Date | null;
  originWorkspaceId: string | null;
  restoredFromCheckpointId: string | null;
  sourceDescriptor: SourceDescriptor | null;
  resolvedSource: ResolvedSource | null;
  persistenceCapability: ConversationRestoreCapability;
  latestCheckpointId: string | null;
  launchMode: LaunchMode;
  outputs: Record<string, unknown>;
}

export interface StateHistoryRow {
  id: string;
  workspaceId: string;
  fromState: WorkspaceState | null;
  toState: WorkspaceState;
  reasonCode: ReasonCode | null;
  occurredAt: Date;
}

export interface WorkspaceListFilter {
  externalId?: string;
  state?: WorkspaceState;
  template?: string;
  metadata?: Record<string, string>;
  createdAfter?: Date;
  createdBefore?: Date;
  limit: number;
  cursor?: string;
}

export interface ActiveCounts {
  global: number;
  byPrincipal: Record<string, number>;
  byTemplate: Record<string, number>;
}

export interface WorkspaceAdmissionClaim {
  workspaceId: string;
  at: Date;
  registrationDigest: Uint8Array;
  registrationExpiresAt: Date;
  limits: {
    globalActiveWorkspaces: number;
    perPrincipalActiveWorkspaces: number;
    perTemplateActiveWorkspaces: Record<string, number>;
  };
}

export interface WorkspaceInsert {
  id: string;
  principalId: string;
  externalId: string;
  idempotencyKey: string;
  requestDigest: string;
  templateId: string;
  templateSnapshot: TemplateSnapshot;
  launchInput: Record<string, unknown> | null;
  metadata: Record<string, string>;
  lifetime?: import("@pstdio/pocketcoder-contracts").WorkspaceLifetime | null;
  deadlineAt: Date;
  createdAt: Date;
  originWorkspaceId?: string | null;
  restoredFromCheckpointId?: string | null;
  sourceDescriptor?: SourceDescriptor | null;
  resolvedSource?: ResolvedSource | null;
  persistenceCapability?: ConversationRestoreCapability;
  latestCheckpointId?: string | null;
  launchMode?: LaunchMode;
  outputs?: Record<string, unknown>;
}

export type WorkspaceInsertResult =
  | { kind: "created" | "replayed"; workspace: WorkspaceRow }
  | {
      kind: "conflict";
      conflict: "idempotency" | "external_id";
      workspace: WorkspaceRow;
    }
  | { kind: "capacity_exceeded" };

export type WorkspacePatch = Partial<
  Pick<
    WorkspaceRow,
    | "terminalIntent"
    | "launchInput"
    | "providerKind"
    | "providerRef"
    | "provisioningMode"
    | "registrationDigest"
    | "registrationExpiresAt"
    | "reconnectDigest"
    | "connectionEpoch"
    | "connectedAt"
    | "disconnectedAt"
    | "readyAt"
    | "lastActivityAt"
    | "launchAttempts"
    | "health"
    | "agentState"
    | "networkState"
    | "failureLogTail"
    | "failureLogTailTruncated"
    | "failureLastLogSeq"
    | "resolvedSource"
    | "persistenceCapability"
    | "latestCheckpointId"
    | "outputs"
  >
>;

export interface TransitionRequest {
  from: readonly WorkspaceState[];
  to: WorkspaceState;
  reason?: ReasonCode | null;
  at: Date;
  patch?: WorkspacePatch;
  expectedConnectionEpoch?: number;
  expectedLastActivityAt?: Date;
  expectedDeadlineAt?: Date;
  check?: () => void;
}

export interface WorkspaceStore {
  extendWorkspaceDeadline(
    id: string,
    principalId: string,
    input: import("@pstdio/pocketcoder-contracts").LifetimeExtension,
    now?: () => Date,
  ): Promise<import("@pstdio/pocketcoder-contracts").LifetimeReceipt>;
  bindWorkspaceRuntime(
    id: string,
    runtime: WorkspaceRuntimeRegistration,
    providerRef: Record<string, unknown>,
  ): Promise<boolean>;
  markWorkspaceRuntimeReady(id: string, incarnationId: string, connectionEpoch: number, at: Date): Promise<boolean>;
  recordFiniteProcess(id: string, connectionEpoch: number, fact: FiniteProcessFact): Promise<boolean>;
  endWorkspaceRuntime(id: string, incarnationId: string, at: Date): Promise<void>;
  insertWorkspace(row: WorkspaceInsert, options?: { maxQueuedWorkspaces?: number }): Promise<WorkspaceInsertResult>;
  getWorkspaceByIdempotency(principalId: string, idempotencyKey: string): Promise<WorkspaceRow | null>;
  getWorkspace(id: string): Promise<WorkspaceRow | null>;
  listWorkspaces(principalId: string, filter: WorkspaceListFilter): Promise<WorkspaceRow[]>;
  readWorkspaceActivity(
    principalId: string | null,
    from: Date,
    to: Date,
  ): Promise<{ template: string; readyAt: Date; terminalAt: Date | null }[]>;
  readAdmissionSnapshot(): Promise<{ counts: ActiveCounts; queued: WorkspaceRow[]; queuedCount: number }>;
  listNonterminal(): Promise<WorkspaceRow[]>;
  countActive(): Promise<ActiveCounts>;
  countQueued(): Promise<number>;
  setQueuedAdmissionReason(id: string, reason: AdmissionReason | null, at: Date): Promise<void>;
  claimWorkspaceAdmission(claim: WorkspaceAdmissionClaim): Promise<WorkspaceRow | null>;
  claimWorkspaceResume(id: string, limits: WorkspaceAdmissionClaim["limits"], at: Date): Promise<boolean>;
  updateWorkspace(id: string, patch: WorkspacePatch, at: Date, expectedConnectionEpoch?: number): Promise<void>;
  waitForWorkspaceChange(id: string, afterSeq: number, timeoutMs: number, signal?: AbortSignal): Promise<void>;
  // Atomic guarded transition: succeeds only when the current state is in
  // `from`, appends state history and the outbox event in the same commit.
  transition(id: string, req: TransitionRequest): Promise<WorkspaceRow | null>;
  listStateHistory(workspaceId: string): Promise<StateHistoryRow[]>;
}

export function purgedContentPatch() {
  return {
    launchInput: null,
    processExecution: null,
    finiteProcess: null,
    health: {},
    outputs: {},
    failureLogTail: null,
    failureLogTailTruncated: false,
    failureLastLogSeq: null,
    resolvedSource: null,
    registrationDigest: null,
    reconnectDigest: null,
  };
}
