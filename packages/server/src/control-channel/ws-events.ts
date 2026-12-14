import { digestOpaque, generateOpaqueSecret } from "@pstdio/pocketcoder-auth";
import {
  type AgentFrame,
  AgentFrameSchema,
  type ExecSpec,
  isTerminal,
  MAX_FRAME_BYTES,
} from "@pstdio/pocketcoder-contracts";
import type { WorkspaceRow } from "@pstdio/pocketcoder-runtime-core";
import type { WSContext, WSEvents } from "hono/ws";
import { activeConnectionWorkspace } from "./connection-authority";
import { type LiveConnection, MAX_CONTROL_RELAY, MAX_INFLIGHT_RELAY } from "./hub";
import { HEARTBEAT_SECONDS } from "./hub-connection";
import { workspaceCredentialsFor } from "./workspace-credentials";
import { execSpecOf, sourceCredentialFor } from "./ws-auth";
import { handleConnectedFrame } from "./ws-frame-handler";
import type { CloseProtocol, WsAuth, WsDeps } from "./ws-types";

const LOG_CHUNK_BYTES = 65_536;

function interruptedRestore(deps: WsDeps, auth: WsAuth, row: Awaited<ReturnType<WsDeps["store"]["getWorkspace"]>>) {
  return (
    auth.mode === "reconnect" && deps.checkpointTransfers && row?.launchMode === "restore" && row.state === "connected"
  );
}

type RegisteredFrame = Extract<AgentFrame, { type: "registered" }>;

async function restoreExec(
  deps: WsDeps,
  connection: LiveConnection,
  row: WorkspaceRow,
  exec: ExecSpec,
  ws: WSContext,
  closeProtocol: CloseProtocol,
) {
  if (!deps.checkpointTransfers || row.launchMode !== "restore" || row.state === "ready" || row.state === "resuming")
    return true;
  const current = await deps.store.getWorkspace(row.id);
  const transfer = current && (await deps.checkpointTransfers.restoreGrant(connection, current));
  if (!transfer || !exec.restore || deps.hub.get(row.id) !== connection) {
    deps.hub.detach(connection);
    await deps.checkpointTransfers.disconnected?.(connection);
    closeProtocol(ws, "restore transfer unavailable");
    return false;
  }
  exec.restore.transfer = transfer;
  return true;
}

async function registrationFailed(deps: WsDeps, row: WorkspaceRow, connection: LiveConnection) {
  const scheduler = deps.scheduler;
  const now = new Date();
  if (row.state === "resuming") await scheduler.beginTermination(row, "failed", "secret_resolution_failed", now);
  else await scheduler.finalize(row, "failed", "secret_resolution_failed", now);
  deps.hub.detach(connection);
  await deps.checkpointTransfers?.disconnected?.(connection);
}

async function recordReconnect(deps: WsDeps, row: WorkspaceRow, epoch: number) {
  const now = new Date();
  await deps.store.updateWorkspace(
    row.id,
    {
      connectionEpoch: epoch,
      connectedAt: now,
      disconnectedAt: row.state === "resuming" ? row.disconnectedAt : null,
    },
    now,
  );
}

async function registerConnection(
  deps: WsDeps,
  auth: WsAuth,
  ws: WSContext,
  frame: RegisteredFrame,
  closeProtocol: CloseProtocol,
): Promise<LiveConnection | null> {
  const row = await deps.store.getWorkspace(auth.workspaceId);
  if (!row || isTerminal(row.state)) {
    closeProtocol(ws, "workspace ended");
    return null;
  }
  if (auth.mode === "register" && row.state !== "provisioning") {
    closeProtocol(ws, "registration no longer valid");
    return null;
  }
  if (frame.payload.template.digest !== row.templateDigest) {
    closeProtocol(ws, "template digest mismatch");
    return null;
  }
  if (interruptedRestore(deps, auth, row)) {
    await deps.scheduler.beginTermination(row, "failed", "restore_failed", new Date());
    closeProtocol(ws, "restore interrupted before readiness");
    return null;
  }
  const epoch = row.connectionEpoch + 1;
  let reconnectCredential: string | undefined;
  let sourceCredential: Awaited<ReturnType<typeof sourceCredentialFor>> = null;
  if (auth.mode === "register") {
    try {
      sourceCredential = await sourceCredentialFor(deps, row);
    } catch {
      deps.log?.(`workspace ${row.id}: source credential resolution failed`);
      await deps.scheduler.finalize(row, "failed", "secret_resolution_failed", new Date());
      closeProtocol(ws, "source credential unavailable");
      return null;
    }
    reconnectCredential = generateOpaqueSecret();
    const updated = await deps.store.transition(row.id, {
      from: ["provisioning"],
      to: "connected",
      at: new Date(),
      patch: {
        connectionEpoch: epoch,
        connectedAt: new Date(),
        disconnectedAt: null,
        registrationDigest: null,
        registrationExpiresAt: null,
        reconnectDigest: digestOpaque(deps.pepper, reconnectCredential),
      },
    });
    if (!updated) {
      closeProtocol(ws, "registration no longer valid");
      return null;
    }
    void deps.cleanupInput?.(row.id).catch(() => {});
  } else {
    await recordReconnect(deps, row, epoch);
  }
  await deps.assertAccountAllowed?.();
  const connection = deps.hub.attach(row.id, frame.connection_id, epoch, ws, auth.protocolVersion);
  connection.lastSeqIn = frame.seq;
  connection.lastSeenAt = new Date();
  connection.registered = row.state !== "resuming";
  try {
    const restoreMode = deps.checkpointTransfers ? "controller_archive" : "provider_installed";
    const credentials = await workspaceCredentialsFor(deps, row);
    if (!(await activeConnectionWorkspace(deps, connection, ["connected", "ready", "resuming"]))) {
      closeProtocol(ws, "workspace ended during credential delivery");
      return null;
    }
    const exec = execSpecOf(row, sourceCredential?.credential ?? null, restoreMode);
    if (exec.source) exec.source.credential_expires_at = sourceCredential?.lease.issuerExpiresAt?.toISOString() ?? null;
    if (!(await restoreExec(deps, connection, row, exec, ws, closeProtocol))) return null;
    await deps.assertAccountAllowed?.();
    deps.hub.send(connection, "registered_ack", {
      epoch,
      credentials,
      ...(reconnectCredential ? { reconnect_credential: reconnectCredential } : {}),
      limits: {
        max_frame_bytes: MAX_FRAME_BYTES,
        // Controls have their own slots beside the ordinary relay budget.
        max_inflight_relay: MAX_INFLIGHT_RELAY + MAX_CONTROL_RELAY,
        log_chunk_bytes: LOG_CHUNK_BYTES,
        heartbeat_seconds: HEARTBEAT_SECONDS,
      },
      exec,
    });
    connection.registered = true;
    deps.hub.resumeTerminals(connection);
    return connection;
  } catch (error) {
    await registrationFailed(deps, row, connection);
    throw error;
  }
}

function parseFrame(
  data: string | ArrayBuffer | Uint8Array,
  auth: WsAuth,
  connection: LiveConnection | null,
  ws: WSContext,
  closeProtocol: CloseProtocol,
): AgentFrame | null {
  const raw = typeof data === "string" ? data : Buffer.from(data as ArrayBuffer).toString("utf8");
  if (Buffer.byteLength(raw) > MAX_FRAME_BYTES) {
    closeProtocol(ws, "frame too large");
    return null;
  }
  const parsed = AgentFrameSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) {
    closeProtocol(ws, "invalid frame");
    return null;
  }
  const frame = parsed.data;
  if (frame.v !== auth.protocolVersion) {
    closeProtocol(ws, "wrong protocol version");
    return null;
  }
  if (frame.workspace_id !== auth.workspaceId) {
    closeProtocol(ws, "wrong workspace");
    return null;
  }
  if (!connection) {
    if (frame.type !== "registered") closeProtocol(ws, "not registered");
    return frame.type === "registered" ? frame : null;
  }
  if (frame.connection_id !== connection.connectionId) {
    closeProtocol(ws, "wrong connection");
    return null;
  }
  if (frame.seq <= connection.lastSeqIn) {
    closeProtocol(ws, "sequence violation");
    return null;
  }
  return frame;
}

async function detachConnection(deps: WsDeps, auth: WsAuth, connection: LiveConnection | null): Promise<void> {
  if (!connection) return;
  const wasLive = deps.hub.detach(connection);
  await deps.checkpointTransfers?.disconnected?.(connection);
  connection.registered = false;
  if (!wasLive) return;
  const row = await deps.store.getWorkspace(auth.workspaceId);
  if (row?.connectionEpoch !== connection.epoch) return;
  if (deps.checkpointTransfers && row.launchMode === "restore" && row.state === "connected") {
    // Installation cannot be replayed safely over a mount that setup may have changed.
    await deps.scheduler.beginTermination(row, "failed", "restore_failed", new Date());
  }
}

async function startDisconnectGrace(deps: WsDeps, connection: LiveConnection, closedAt: Date) {
  const row = await activeConnectionWorkspace(deps, connection, ["connected", "ready", "resuming"]);
  if (!row) return;
  // A reconnect can advance the epoch between the read and the locked write.
  await deps.store.updateWorkspace(row.id, { disconnectedAt: closedAt }, new Date(), connection.epoch);
}

// Admit frames in arrival order. State changes stay ordered, while buffered replies can
// release their pending caller even when a credential operation is waiting on the database.
export function agentWsEvents(deps: WsDeps) {
  return (c: { get: (key: string) => unknown }): WSEvents => {
    const auth = c.get("wsAuth") as WsAuth;
    let conn: LiveConnection | null = null;
    let closed = false;
    let admitted = Promise.resolve();
    let handled = Promise.resolve();
    const pendingCredentials = new Set<string>();

    const closeProtocol = (ws: WSContext, message: string) => {
      deps.log?.(`ws ${auth.workspaceId}: protocol error: ${message}`);
      ws.close(1008, message);
    };

    function schedule(connection: LiveConnection, ws: WSContext, frame: AgentFrame) {
      if (frame.type === "proxy_response") return handleConnectedFrame(deps, connection, ws, frame, closeProtocol);
      const key = credentialRetry(frame);
      if (key && pendingCredentials.has(key)) return;
      if (key) pendingCredentials.add(key);
      handled = handled
        .then(() => handleConnectedFrame(deps, connection, ws, frame, closeProtocol))
        .catch((error) => fail(ws, error))
        .finally(() => {
          if (key) pendingCredentials.delete(key);
        });
      return handled;
    }

    function fail(ws: WSContext, error: unknown) {
      deps.log?.(`ws ${auth.workspaceId}: ${String(error)}`);
      closeProtocol(ws, "internal error");
    }

    async function admit(data: string | ArrayBuffer | Uint8Array, ws: WSContext) {
      await deps.assertAccountAllowed?.();
      const frame = parseFrame(data, auth, conn, ws, closeProtocol);
      if (!frame) return {};
      if (!conn) {
        conn = await registerConnection(deps, auth, ws, frame as RegisteredFrame, closeProtocol);
        if (closed && conn) deps.hub.disconnectRelays(conn);
        return {};
      }
      conn.lastSeqIn = frame.seq;
      conn.lastSeenAt = new Date();
      return { handling: schedule(conn, ws, frame) };
    }

    return {
      onMessage: (event, ws) => {
        if (closed) return;
        const previous = admitted;
        const admission = Promise.withResolvers<void>();
        admitted = admission.promise;
        const process = async () => {
          await previous;
          try {
            const { handling } = await admit(event.data as string | ArrayBuffer | Uint8Array, ws);
            admission.resolve();
            await handling;
          } catch (error) {
            fail(ws, error);
          } finally {
            admission.resolve();
          }
        };
        void (deps.activity ? deps.activity.run(process) : process())
          .catch(() => closeProtocol(ws, "account fenced"))
          .finally(admission.resolve);
      },
      onClose: () => {
        if (closed) return;
        closed = true;
        if (conn) deps.hub.disconnectRelays(conn);
        // The supervisor can close immediately after its exit frame. Admission schedules
        // ordered handlers, which still need the live connection to record that exit.
        const closedAt = new Date();
        const detach = async () => {
          if (!conn) await admitted;
          if (!conn) return;
          try {
            // A stalled handler must not delay the scheduler's disconnect deadline.
            await startDisconnectGrace(deps, conn, closedAt);
          } finally {
            await admitted;
            await handled;
            await detachConnection(deps, auth, conn);
          }
        };
        void (deps.activity ? deps.activity.track(detach) : detach()).catch(() => {});
      },
    };
  };
}

// Retries with the same identity need one queued delivery. A later retry is still accepted
// if the first handler failed or its reply was lost.
function credentialRetry(frame: AgentFrame) {
  if (frame.type === "credential_renew") return `renew:${frame.payload.lease_id}:${frame.payload.request_id}`;
  if (frame.type === "credential_installed")
    return `installed:${frame.payload.previous_lease_id}:${frame.payload.lease_id}`;
  return undefined;
}
