import type { InputObjectReference, managed } from "@pstdio/pocketcoder-contracts";
import type { ManagedSessionIdentity } from "./managed-sessions";

// One durable stop receipt, reused by retries.
export interface ManagedCancelRecord {
  cancelId: string;
  scope: "request" | "session";
  acceptedAt: string;
  completedAt: string | null;
}
// A session purge, persisted once. Each workspace the session used is listed with its purge time.
export interface ManagedPurgeRecord {
  acceptedAt: string;
  completedAt: string | null;
  workspaces: { workspaceId: string; purgedAt: string | null }[];
}
// The workspace the placement owner created for a session before it could bind it.
export interface ManagedPlacementIntent {
  templateName: string;
  templateVersion: string;
  templateDigest: string;
  workspaceId: string;
  generation: number;
  requestedAt: string;
}
// Stored on the existing canonical conversation request, including after content retention ends.
export interface ManagedRequestRecord {
  keyId: string;
  input: managed.RequestInput | null;
  contentRemoved?: boolean;
  physicalExecution?: import("@pstdio/pocketcoder-contracts").WorkloadExecutionReference;
  attempts?: {
    execution: import("@pstdio/pocketcoder-contracts").WorkloadExecutionReference;
    fingerprint: string;
    bindingRevision: number | null;
    neverStartedAt: string;
  }[];
  cancel?: ManagedCancelRecord;
  request: managed.Request;
  sequence: number;
  queueBytes: number;
  queueReleased: boolean;
  bindingRevision: number | null;
}
export interface ManagedQueueLimits {
  count: number;
  bytes: number;
}
// A stop command reports the execution records that now need a targeted producer cancel.
export interface ManagedStopResult {
  receipt: managed.CancelReceipt;
  executions: import("@pstdio/pocketcoder-contracts").ExecutionRecord[];
}
export interface ManagedRequestStore {
  refuse(authority: import("./managed-runtime").ManagedLeaseAuthority, at: Date): Promise<void>;
  completeCleanup(workspaceId: string): Promise<void>;
  accept(
    keyId: string,
    sessionId: string,
    input: managed.RequestInput,
    limits: ManagedQueueLimits,
  ): Promise<{ replayed: boolean; request: managed.Request }>;
  get(keyId: string, sessionId: string, requestId: string): Promise<managed.Request>;
  cancel(keyId: string, sessionId: string, requestId: string, at: Date): Promise<ManagedStopResult>;
  prepare(at: Date, seedBytes?: number): Promise<void>;
  // The committed history sent with a managed request, for an agent that starts without its own
  // memory. Null when the request is not managed or its adapter takes no history seed.
  historySeed(
    record: import("@pstdio/pocketcoder-contracts").ExecutionRecord,
    workspace: import("./workspaces").WorkspaceRow,
    maxBytes?: number,
    // Also build history through the saved turn when restoration is available.
    throughTurnId?: string,
  ): Promise<{
    messages: import("@pstdio/pocketcoder-contracts").PriorMessage[];
    restoreMessages?: import("@pstdio/pocketcoder-contracts").PriorMessage[];
    trimmed: boolean;
    position: number;
  } | null>;
}
export interface ManagedFileStore {
  register(
    keyId: string,
    sessionId: string,
    input: managed.InputUpload,
    limits: { fileBytes: number; stagedBytes: number; files: number; transfers: number; retentionMs: number },
  ): Promise<managed.InputObject>;
  get(keyId: string, sessionId: string, inputId: string): Promise<managed.InputObject>;
  upload(
    keyId: string,
    sessionId: string,
    inputId: string,
  ): Promise<{ principalId: string; reference: InputObjectReference; sessionId: string; expiresAt: Date }>;
  exports(keyId: string, sessionId: string, requestId?: string): Promise<managed.ExportObject[]>;
  content(keyId: string, sessionId: string, exportId: string): Promise<Uint8Array>;
}
export interface ManagedCapacityIdentity extends ManagedSessionIdentity {
  workspaceId: string;
  generation: number;
}
export interface ManagedCapacityRecord {
  principalId: string;
  profile: string;
  owner: string;
  group: string;
  templateVersion: string | null;
  templateDigest: string;
  placementKey: string;
  sessions: { sessionId: string; generation: number; stoppedAt: string | null }[];
  state: "reserved" | "launch_claimed" | "active" | "cleanup_pending" | "released";
  launchAttempt: number;
  submitted: boolean;
  drainingAt: string | null;
  lastUsedAt: string;
  cleanup: managed.CleanupReceipt | null;
}
export interface ManagedCapacityStore {
  reserve(identity: ManagedSessionIdentity, generation: number, at: Date): Promise<ManagedPlacementIntent | null>;
  cancelPlacement(identity: ManagedSessionIdentity, workspaceId: string, at: Date, state?: "failed"): Promise<boolean>;
  retire(identity: ManagedSessionIdentity, at: Date): Promise<boolean>;
  drains(): Promise<{ workspaceId: string; principalId: string }[]>;
  // Begins draining compute that its profile's warm period (idleSeconds) has left unused.
  drainIdle(at: Date): Promise<void>;
  // Begins draining one workspace so a purge can remove it. Busy compute is left for a later call.
  drainForPurge(workspaceId: string, at: Date): Promise<void>;
  releaseUnlaunched(workspaceId: string, at: Date): Promise<void>;
  reconcile(at: Date): Promise<void>;
  place(identity: ManagedCapacityIdentity): Promise<void>;
  managed(workspaceId: string): Promise<boolean>;
  claimLaunch(workspaceId: string, attempt: number, at: Date): Promise<void>;
  notSubmitted(workspaceId: string, attempt: number, at: Date): Promise<void>;
  cleanupPending(workspaceId: string, attempt: number, at: Date): Promise<void>;
  cleanup(
    workspaceId: string,
    attempt: number,
    basis: "never_launched" | "provider_fenced",
    at: Date,
  ): Promise<managed.CleanupReceipt | null>;
  processStopped(identity: ManagedCapacityIdentity, incarnationId: string, at: Date): Promise<void>;
}

// A session's files saved after one completed turn, held by the controller.
export interface ManagedRecoveryPoint {
  id: string;
  principalId: string;
  sessionId: string;
  requestId: string;
  turnId: string;
  workspaceId: string;
  generation: number;
  templateDigest: string;
  archiveName: string | null;
  archiveDigest: string | null;
  archiveBytes: number | null;
  inputIds: string[];
  committedAt: Date | null;
}
export interface ManagedRecoveryPointStore {
  // Opens one upload for a managed request on an adapter with `recovery-points`; null otherwise.
  grant(
    record: import("@pstdio/pocketcoder-contracts").ExecutionRecord,
    workspace: import("./workspaces").WorkspaceRow,
    grantDigest: string,
    expiresAt: Date,
    at: Date,
  ): Promise<{ id: string; generation: number } | null>;
  claimUpload(id: string, grantDigest: string, at: Date): Promise<ManagedRecoveryPoint | null>;
  uploaded(id: string, archive: { name: string; digest: string; bytes: number }): Promise<boolean>;
  // Lets the session's next compute read its committed point once.
  grantRestore(id: string, grantDigest: string, expiresAt: Date): Promise<void>;
  claimRestore(id: string, grantDigest: string, at: Date): Promise<ManagedRecoveryPoint | null>;
  latest(principalId: string, sessionId: string): Promise<ManagedRecoveryPoint | null>;
  // Retired points, and points that never committed once their grant expired.
  sweep(at: Date): Promise<{ id: string; archiveName: string | null }[]>;
  forget(ids: string[]): Promise<void>;
  // Which of these point IDs still have a row.
  known(ids: string[]): Promise<string[]>;
}
