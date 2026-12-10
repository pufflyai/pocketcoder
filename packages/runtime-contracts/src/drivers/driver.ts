import type {
  CheckpointManifest,
  InstalledWorkload,
  PersistenceMount,
  PoolProviderInput,
  ProviderInput,
  ProviderOperation,
  TemplateSnapshot,
} from "@pstdio/pocketcoder-contracts";
import type { WorkspaceRow } from "../types";
import type { InputProjectionRef, InputProjectionStorage, PublishedInputProjection } from "./inputs";

export interface ProviderRef {
  kind: string;
  id: string;
  [key: string]: unknown;
}

export interface WorkspaceLaunch {
  workspace: WorkspaceRow;
  input: ProviderInput;
  mounts: RuntimeMountRef[];
  secrets: RuntimeSecretRef[];
}

export interface ProviderState {
  // Opaque execution lifetime: this must change whenever the container starts again.
  containerIdentity?: string;
  exists: boolean;
  running: boolean;
  exitCode: number | null;
  detail?: string;
  // The provider will never start this workload, for example a Pod an admission policy denied.
  refused?: boolean;
  // Observed producer and qualified storage for this exact incarnation. An
  // omitted descriptor advertises no canonical workload capabilities.
  workload?: InstalledWorkload;
  inputStorage?: InputProjectionStorage;
}

export interface DiscoveredProvider {
  workspaceId: string;
  templateDigest: string;
  ref: ProviderRef;
}

export interface WarmRuntimeLaunch {
  runtimeId: string;
  template: TemplateSnapshot;
  input: PoolProviderInput;
  expiresAt: Date;
}

export interface DiscoveredWarmProvider {
  runtimeId: string;
  templateDigest: string;
  ref: ProviderRef;
}

// Thrown by create when it failed before submitting any provider object: there is nothing to clean up,
// so the launch is retried within its attempt limit and then fails with this cause.
export class ProviderNotSubmittedError extends Error {
  constructor(override readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "ProviderNotSubmittedError";
  }
}

// Shared storage the controller cannot use: unreachable, stale after a server change, or not writable.
export class SharedStorageUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SharedStorageUnavailableError";
  }
}

export interface WorkspaceDriver {
  readonly kind: string;
  // A controller with both hosted runtimes selects the driver from the immutable template.
  forTemplate?(template: {
    spec: TemplateSnapshot["spec"];
    manifest?: TemplateSnapshot["manifest"] | null;
  }): WorkspaceDriver | undefined;
  forProvider?(kind: string): WorkspaceDriver;
  // Input storage profiles this deployment can qualify. Omitted means the Docker controller-readonly profile.
  readonly inputStorageProfiles?: readonly InputProjectionStorage["profile"][];
  // Operations this provider cannot serve. The API refuses them with operation.unsupported.
  readonly unsupportedOperations?: readonly ProviderOperation[];
  create(launch: WorkspaceLaunch): Promise<ProviderRef>;
  createWarm(launch: WarmRuntimeLaunch): Promise<ProviderRef>;
  uncommittedWarmProvider?(runtime: { id: string; templateDigest: string }): Promise<ProviderRef>;
  // Resolves null when the driver proves the launch left no provider object.
  uncommittedProvider?(
    workspace: Pick<
      WorkspaceRow,
      "id" | "templateDigest" | "registrationExpiresAt" | "templateSnapshot" | "providerKind"
    >,
    at: Date,
  ): Promise<ProviderRef | null>;
  // Throws, naming the cause, when configured shared storage cannot serve launches; readiness reports it.
  checkSharedStorage?(): Promise<void>;
  // Adds the provider identity an older release did not save. Returns null when the
  // reference needs nothing and throws when the identity cannot be proved.
  legacyProvider?(ref: ProviderRef, owner: { id: string; templateDigest: string }): Promise<ProviderRef | null>;
  inspect(ref: ProviderRef): Promise<ProviderState>;
  // Lifecycle observation needs current provider identity, not repeated adapter
  // qualification. Admission and public capability inspection still use inspect.
  inspectState?(ref: ProviderRef): Promise<ProviderState>;
  // Confirms a suspended or resumed sandbox. False means its provider identity is gone.
  pause?(ref: ProviderRef): Promise<boolean>;
  resume?(ref: ProviderRef, deadlineAt: Date): Promise<boolean>;
  // Resolves only after the selected pinned objects and ordered manifest are published and verified.
  // Dispatch owners must await this before sending an execution to the producer.
  publishInputs?(ref: ProviderRef, input: InputProjectionRef): Promise<PublishedInputProjection>;
  // Called by finalization after the execution can no longer read its inputs. Canonical pins have a separate owner.
  releaseInputProjection?(ref: ProviderRef, manifestId: string): Promise<void>;
  // Runtime stop and object deletion are separate so persistence workflows
  // can snapshot a quiesced workload before deleting the provider object.
  stop(ref: ProviderRef, graceSeconds: number): Promise<void>;
  terminationEvidence?(ref: ProviderRef): Promise<Record<string, unknown> | null>;
  remove(ref: ProviderRef): Promise<void>;
  // Delete all workspace input artifacts after termination, including inputs
  // left by a create that never committed its provider reference.
  purgeInput(workspaceId: string): Promise<void>;
  // Every provider object labeled as a pocketcoder workspace, for
  // restart reconciliation and quarantine of unknown objects.
  list(): Promise<DiscoveredProvider[]>;
  listWarm(): Promise<DiscoveredWarmProvider[]>;
  cleanupWarmInput?(runtimeId: string): Promise<void>;
  // File and shell access to a running workload, for agents attached from another controller.
  // It runs with the workload's own user and environment and never hands out a provider credential.
  workspaceTools?(ref: ProviderRef): Promise<WorkspaceTools>;
}

export interface WorkspaceTools {
  exec(input: {
    command: string;
    cwd: string;
    env?: Record<string, string>;
    timeoutMs: number;
  }): Promise<{ exitCode: number | null; timedOut: boolean; stdout: string; stderr: string }>;
  read(path: string): Promise<Uint8Array>;
  write(path: string, content: Uint8Array): Promise<void>;
}

// Runtime mount refs are internal driver-neutral capabilities. Docker consumes
// host paths or bounded disposable mounts; Kubernetes consumes bounded emptyDir
// or an opaque shared allocation resolved by its configured storage owner. Public APIs
// and template manifests never contain either physical form.
export type RuntimeMountSource =
  | { kind: "host-path"; path: string }
  | { kind: "tmpfs"; maxBytes: number; uid: number; gid: number }
  | { kind: "shared-filesystem"; allocationId: string; directory: string }
  | { kind: "empty-dir"; maxBytes: number };

export interface RuntimeMountRef {
  name: string;
  target: string;
  source: RuntimeMountSource;
  readOnly?: boolean;
}

export interface WorkspaceTransferRuntime {
  prepareStorage(workspace: WorkspaceRow): Promise<RuntimeMountRef[]>;
  cleanupWorkspace(workspace: WorkspaceRow): Promise<void>;
}

export interface RuntimeSecretRef {
  name: string;
  target: string;
  source: { kind: "host-path"; path: string } | { kind: "kubernetes-secret"; secretName: string; key: string };
}

export interface WorkspaceSecretResolver {
  // Runtime credentials remain workspace-readable files. Source credentials
  // use the separate setup-only value contract and are never mounted.
  resolve(workspace: WorkspaceRow): Promise<RuntimeSecretRef[]>;
  resolveSourceCredential(workspace: WorkspaceRow): Promise<string | null>;
}

export interface StorageRef {
  kind: string;
  id: string;
  [key: string]: unknown;
}

export interface CheckpointRef {
  kind: string;
  id: string;
  [key: string]: unknown;
}

export interface StorageAllocation {
  // Trusted finite-output owners keep this allocation until extraction settles.
  retainForExtraction?: boolean;
  storageId: string;
  workspaceId: string;
  mounts: PersistenceMount[];
  uid: number;
  gid: number;
  // The workload image. Its user owns what the workload writes, so a cleanup helper can run it.
  image?: string;
}

export interface AllocatedStorage {
  ref: StorageRef;
  mounts: RuntimeMountRef[];
}

export interface SnapshotResult {
  ref: CheckpointRef;
  manifest: CheckpointManifest;
  manifestDigest: string;
  storedBytes: number;
}

export interface DiscoveredStorage {
  storageId: string;
  workspaceId: string | null;
  ref: StorageRef;
}

export interface DiscoveredCheckpoint {
  checkpointId: string;
  ref: CheckpointRef;
}

export interface WorkspaceStorageDriver {
  readonly kind: string;
  allocate(input: StorageAllocation): Promise<AllocatedStorage>;
  runtimeMounts(ref: StorageRef, mounts: PersistenceMount[]): Promise<RuntimeMountRef[]>;
  cloneCheckpoint(checkpoint: CheckpointRef, target: StorageRef, manifest: CheckpointManifest): Promise<void>;
  snapshot(
    storage: StorageRef,
    checkpointId: string,
    templateDigest: string,
    mounts: PersistenceMount[],
  ): Promise<SnapshotResult>;
  verifyCheckpoint(ref: CheckpointRef, expected: CheckpointManifest): Promise<CheckpointManifest>;
  deleteStorage(ref: StorageRef): Promise<void>;
  completeExtraction?(ref: StorageRef): Promise<void>;
  readExports?(
    ref: StorageRef,
    mounts: string[],
    limits: { bytes: number; files: number },
    signal: AbortSignal,
  ): Promise<ExportExtraction>;
  deleteCheckpoint(ref: CheckpointRef): Promise<void>;
  listStorage(): Promise<DiscoveredStorage[]>;
  listCheckpoints(): Promise<DiscoveredCheckpoint[]>;
}

export interface ExportExtraction {
  files: { name: string; bytes: Uint8Array }[];
  errors: string[];
}
