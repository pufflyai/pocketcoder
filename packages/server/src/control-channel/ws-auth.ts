import { verifyOpaque } from "@pstdio/pocketcoder-auth";
import {
  CHECKPOINT_TRANSFER_MIN_PROTOCOL_VERSION,
  type ExecSpec,
  errorEnvelope,
  HEADER_PROTOCOL,
  HEADER_RECONNECT,
  HEADER_REGISTRATION,
  HEADER_WORKSPACE,
  isTerminal,
  managed,
  type ProtocolVersion,
  parseDurationMs,
  type RestoreMode,
  RUNTIME_CREDENTIAL_MIN_PROTOCOL_VERSION,
  runtimeCredentialPath,
  runtimeCredentialReferences,
  SESSION_CREDENTIAL_MIN_PROTOCOL_VERSION,
  SOURCE_CREDENTIAL_MIN_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  snapshotServices,
  TERMINAL_REPLAY_BUFFER_BYTES,
  templateCredentialReferences,
  WAITING_RUNTIME_MIN_PROTOCOL_VERSION,
  waitingExecSpec,
} from "@pstdio/pocketcoder-contracts";
import type { WorkspaceRow } from "@pstdio/pocketcoder-runtime-core";
import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "../http/middleware";
import type { WsAuth, WsDeps } from "./ws-types";

interface WsCredentials {
  protocolVersion: number;
  workspaceId: string;
  registration?: string;
  reconnect?: string;
}

type WsAuthResult = { auth: WsAuth } | { error: string };

export function sourceCredentialReference(row: WorkspaceRow): string | null {
  if (row.launchMode !== "create" || !row.sourceDescriptor) return null;
  return row.templateSnapshot.spec.source?.repositories[row.sourceDescriptor.repository]?.credential ?? null;
}

function validRegistration(deps: WsDeps, row: WorkspaceRow, secret: string): boolean {
  return (
    row.state === "provisioning" &&
    row.registrationDigest !== null &&
    row.registrationExpiresAt !== null &&
    row.registrationExpiresAt > new Date() &&
    verifyOpaque(deps.pepper, secret, row.registrationDigest)
  );
}

function validReconnect(deps: WsDeps, row: WorkspaceRow, secret: string): boolean {
  return (
    ["connected", "ready", "resuming", "preserving", "terminating"].includes(row.state) &&
    row.reconnectDigest !== null &&
    verifyOpaque(deps.pepper, secret, row.reconnectDigest)
  );
}

function waitingProtocolRejected(row: WorkspaceRow, protocol: number) {
  return Boolean(
    row.runtimeRegistration?.endedAt ||
      ((row.runtimeRegistration || row.templateSnapshot.manifest) && protocol < WAITING_RUNTIME_MIN_PROTOCOL_VERSION),
  );
}

async function authenticateRegistration(
  deps: WsDeps,
  credentials: WsCredentials,
  initial: WorkspaceRow,
  secret: string,
): Promise<WsAuthResult> {
  let row: WorkspaceRow | null = initial;
  if (!validRegistration(deps, row, secret)) {
    return { error: "Invalid or expired registration secret." };
  }
  // The driver verifies the live image and mount after create returns. Keep
  // the one-use registration pending until that owner has bound its evidence.
  while (row.templateSnapshot.manifest && !row.runtimeRegistration) {
    await Bun.sleep(50);
    row = await deps.store.getWorkspace(credentials.workspaceId);
    if (!row || row.purgeRequestedAt || !validRegistration(deps, row, secret))
      return { error: "Runtime preparation failed or registration expired." };
  }
  return {
    auth: {
      workspaceId: credentials.workspaceId,
      mode: "register",
      protocolVersion: credentials.protocolVersion as ProtocolVersion,
    },
  };
}

// Managed workspaces receive only per-session leases, which older supervisors cannot install. The
// references are the ones session delivery issues: runtime policy references or workload slots.
export function sessionCredentialsUnsupported(
  row: Pick<WorkspaceRow, "metadata" | "templateSnapshot">,
  protocolVersion: number,
) {
  return Boolean(
    row.metadata?.[managed.MANAGED_SESSION_METADATA] &&
      templateCredentialReferences(row.templateSnapshot).length &&
      protocolVersion < SESSION_CREDENTIAL_MIN_PROTOCOL_VERSION,
  );
}

async function authenticateConnection(deps: WsDeps, credentials: WsCredentials): Promise<WsAuthResult> {
  if (!SUPPORTED_PROTOCOL_VERSIONS.includes(credentials.protocolVersion as ProtocolVersion)) {
    return { error: "Unsupported agent protocol version." };
  }
  if (!credentials.workspaceId || (!credentials.registration && !credentials.reconnect)) {
    return { error: "Missing workspace credentials." };
  }
  const row = await deps.store.getWorkspace(credentials.workspaceId);
  if (
    row &&
    runtimeCredentialReferences(row.templateSnapshot.spec).length &&
    credentials.protocolVersion < RUNTIME_CREDENTIAL_MIN_PROTOCOL_VERSION
  )
    return { error: "Runtime credentials require agent protocol version 9." };
  if (row && sessionCredentialsUnsupported(row, credentials.protocolVersion))
    return { error: "Session credentials require agent protocol version 15." };
  if (row && waitingProtocolRejected(row, credentials.protocolVersion))
    return { error: `Waiting runtime is ended or requires protocol version ${WAITING_RUNTIME_MIN_PROTOCOL_VERSION}.` };
  if (!row || row.purgeRequestedAt || isTerminal(row.state)) return { error: "Unknown workspace." };
  if (
    deps.checkpointTransfers &&
    row.launchMode === "restore" &&
    credentials.protocolVersion < CHECKPOINT_TRANSFER_MIN_PROTOCOL_VERSION
  ) {
    return { error: "Checkpoint restore requires agent protocol version 7." };
  }
  if (sourceCredentialReference(row) && credentials.protocolVersion < SOURCE_CREDENTIAL_MIN_PROTOCOL_VERSION) {
    return { error: "Source credentials require agent protocol version 8." };
  }
  if (credentials.registration) return authenticateRegistration(deps, credentials, row, credentials.registration);
  if (!validReconnect(deps, row, credentials.reconnect ?? "")) {
    return { error: "Invalid reconnect credential." };
  }
  return {
    auth: {
      workspaceId: credentials.workspaceId,
      mode: "reconnect",
      protocolVersion: credentials.protocolVersion as ProtocolVersion,
    },
  };
}

export function agentConnectValidator(deps: WsDeps): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const reject = (message: string) =>
      c.json(errorEnvelope("auth.invalid_key", message, c.get("requestId") ?? ""), 401);
    const result = await authenticateConnection(deps, {
      protocolVersion: Number(c.req.header(HEADER_PROTOCOL)),
      workspaceId: c.req.header(HEADER_WORKSPACE) ?? "",
      ...(c.req.header(HEADER_REGISTRATION) ? { registration: c.req.header(HEADER_REGISTRATION) } : {}),
      ...(c.req.header(HEADER_RECONNECT) ? { reconnect: c.req.header(HEADER_RECONNECT) } : {}),
    });
    if ("error" in result) return reject(result.error);
    c.set("wsAuth" as never, result.auth as never);
    await next();
  };
}

// Alpha and v1 templates share the controller's source policy, so both check out the same way.
function sourceExecOf(row: WorkspaceRow, credential: string | null): ExecSpec["source"] {
  const { source, persistence } = row.templateSnapshot.spec;
  const repository = source && row.sourceDescriptor ? source.repositories[row.sourceDescriptor.repository] : undefined;
  const mount = source && persistence.mounts.find(({ name }) => name === source.destinationMount);
  if (!row.sourceDescriptor || !repository || !mount) return null;
  return {
    ...row.sourceDescriptor,
    url: repository.url,
    destination: mount.target,
    max_bytes: mount.maxBytes,
    max_files: mount.maxFiles,
    credential,
    credential_expires_at: null,
  };
}

export function execSpecOf(row: WorkspaceRow, sourceCredential: string | null, restoreMode: RestoreMode): ExecSpec {
  if (row.runtimeRegistration?.template) {
    const exec = waitingExecSpec(
      row.runtimeRegistration.template,
      row.runtimeRegistration.incarnationId,
      row.launchMode,
      row.launchInput,
    );
    return {
      ...exec,
      source: sourceExecOf(row, sourceCredential),
      restore:
        row.restoredFromCheckpointId && row.originWorkspaceId
          ? {
              mode: restoreMode,
              checkpoint_id: row.restoredFromCheckpointId,
              origin_workspace_id: row.originWorkspaceId,
              transfer: null,
            }
          : null,
    };
  }
  const spec = row.templateSnapshot.spec;
  const harness = spec.harness;
  if (!harness) throw new Error("Template has no supported runtime. Publish a native session template.");
  return {
    setup: spec.setup
      .filter((step) => step.runOn.includes(row.launchMode))
      .map((step) => ({ ...step, env: materializeSecretEnv(step.env) })),
    harness: { ...harness, env: materializeSecretEnv(harness.env) },
    env: materializeSecretEnv(spec.env),
    services: snapshotServices(row.templateSnapshot),
    previews: spec.previews,
    display: spec.display,
    terminal: spec.terminal
      ? {
          command: spec.terminal.command,
          env: materializeSecretEnv(spec.terminal.env),
          ...(spec.terminal.cwd ? { cwd: spec.terminal.cwd } : {}),
          max_sessions: spec.terminal.maxSessions,
          idle_timeout_seconds: Math.ceil(parseDurationMs(spec.terminal.idleTimeout) / 1000),
          replay_buffer_bytes: TERMINAL_REPLAY_BUFFER_BYTES,
        }
      : null,
    timeouts: spec.timeouts,
    security: { writable_memory_paths: spec.security.writableMemoryPaths },
    network:
      spec.network.mode === "restricted"
        ? {
            mode: "restricted",
            proxy_url: "http://127.0.0.1:18080",
            health_url: "http://127.0.0.1:18082/healthz",
          }
        : { mode: "unrestricted" },
    launch_mode: row.launchMode,
    source: sourceExecOf(row, sourceCredential),
    restore:
      row.restoredFromCheckpointId && row.originWorkspaceId
        ? {
            mode: restoreMode,
            checkpoint_id: row.restoredFromCheckpointId,
            origin_workspace_id: row.originWorkspaceId,
            transfer: null,
          }
        : null,
    persistence: {
      mounts: spec.persistence.mounts.map(({ name, target }) => ({ name, target })),
      conversation_restore: row.persistenceCapability,
    },
    checkpoint_hook: spec.checkpointHook
      ? {
          command: spec.checkpointHook.command,
          timeout_seconds: spec.checkpointHook.timeoutSeconds,
          env: materializeSecretEnv(spec.checkpointHook.env),
          ...(spec.checkpointHook.cwd ? { cwd: spec.checkpointHook.cwd } : {}),
        }
      : null,
    outputs: spec.outputs,
  };
}

export async function sourceCredentialFor(deps: Pick<WsDeps, "store" | "workspaceLeases">, row: WorkspaceRow) {
  const reference = sourceCredentialReference(row);
  if (!reference) return null;
  if (!deps.workspaceLeases) throw new Error("No setup issuer is configured.");
  const previous = (await deps.store.listPendingWorkspaceLeases(row.id)).find(
    (lease) =>
      lease.purpose === "setup-issuer" &&
      lease.secretName === reference.slice(10) &&
      ["requested", "issued", "delivered"].includes(lease.state),
  );
  return previous
    ? deps.workspaceLeases.replay(row.id, previous.id)
    : deps.workspaceLeases.issue(row.id, reference.slice(10), "setup-issuer");
}

function materializeSecretEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).map(([key, value]) => [
      key,
      value.startsWith("secretRef:") ? runtimeCredentialPath(value) : value,
    ]),
  );
}
