import { randomUUID } from "node:crypto";
import {
  type CheckpointPrepared,
  type ClientTerminalMessage,
  PROTOCOL_VERSION,
  type PrepareCheckpointArchive,
  type ProtocolVersion,
  type ProxyRequest,
  type ProxyResponse,
  type ProxyStreamChunk,
  type ProxyStreamEnd,
  type ProxyStreamStart,
  type ServerFrame,
  STREAMING_MIN_PROTOCOL_VERSION,
  type TerminalClosed,
  type TerminalOpened,
  type TerminalOutput,
} from "@pstdio/pocketcoder-contracts";
import type { ConnectionHub } from "@pstdio/pocketcoder-runtime-core";
import type { WSContext } from "hono/ws";
import { PreviewSocketBridge } from "../previews/socket-bridge";
import { RelayStreamRegistry, type RelayStreamResponse } from "../relay/relay-stream-channel";
import { type TerminalBridgeCallbacks, TerminalBridgeRegistry } from "../terminals/terminal-bridge";
import { bufferedRelay, MAX_INFLIGHT_RELAY, ordinaryRelays } from "./buffered-relay";
import { type LiveConnection, SILENT_MS } from "./hub-connection";

export type { LiveConnection } from "./hub-connection";

import { type AttachmentEvent, AttachmentRegistry } from "./hub-attachments";
import { CheckpointRegistry } from "./hub-checkpoints";

// In-memory registry of live supervisor connections. Exactly one connection
// (the latest accepted epoch) may speak for a workspace. Nothing here is
// durable; PGlite only records epoch metadata.

export { MAX_CONTROL_RELAY, MAX_INFLIGHT_RELAY } from "./buffered-relay";

export class Hub implements ConnectionHub {
  readonly previewSockets = new PreviewSocketBridge((conn, payload) => this.send(conn, "preview_socket", payload));
  private readonly byWorkspace = new Map<string, LiveConnection>();
  private readonly archiveCheckpoints = new CheckpointRegistry(
    (connection) => this.byWorkspace.get(connection.workspaceId) === connection,
    (connection, type, payload) => this.send(connection, type, payload),
  );
  private readonly attachments = new AttachmentRegistry<LiveConnection>(
    (connection) => this.byWorkspace.get(connection.workspaceId) === connection,
  );
  private readonly terminals: TerminalBridgeRegistry;
  private readonly relayStreams = new RelayStreamRegistry<LiveConnection>(
    (connection) => this.byWorkspace.get(connection.workspaceId) === connection,
    (connection, type, payload) => this.send(connection, type, payload),
  );

  constructor(callbacks: TerminalBridgeCallbacks = {}) {
    this.terminals = new TerminalBridgeRegistry(callbacks);
  }

  attach(
    workspaceId: string,
    connectionId: string,
    epoch: number,
    ws: WSContext,
    protocolVersion: ProtocolVersion = PROTOCOL_VERSION,
  ): LiveConnection {
    // A newer connection replaces an older one; the stale socket closes.
    const existing = this.byWorkspace.get(workspaceId);
    if (existing) {
      this.dropPending(existing);
      try {
        existing.ws.close(1000, "replaced by newer connection");
      } catch {
        // Already closed.
      }
    }
    const conn: LiveConnection = {
      workspaceId,
      connectionId,
      epoch,
      ws,
      lastSeqIn: -1,
      lastSeenAt: new Date(),
      seqOut: 0,
      inflight: new Map(),
      streams: new Map(),
      registered: false,
      restoreInstalled: false,
      harnessRunning: false,
      protocolVersion,
      checkpoints: new Map(),
      attachments: new Map(),
    };
    this.byWorkspace.set(workspaceId, conn);
    return conn;
  }

  // Detaches only if `conn` is still the live connection for its workspace.
  detach(conn: LiveConnection): boolean {
    const current = this.byWorkspace.get(conn.workspaceId);
    if (current !== conn) return false;
    this.dropPending(conn);
    this.byWorkspace.delete(conn.workspaceId);
    return true;
  }

  // A frozen or cut-off agent keeps its socket open but sends nothing, and the socket alone may not
  // notice for minutes. Closing it starts the workspace's disconnect grace like any other drop.
  closeSilent(now: Date) {
    const silent = [...this.byWorkspace.values()].filter(
      (conn) => conn.registered && now.getTime() - conn.lastSeenAt.getTime() > SILENT_MS,
    );
    for (const conn of silent) conn.ws.close(4000, "no heartbeat");
    return silent.map((conn) => conn.workspaceId);
  }

  get(workspaceId: string): LiveConnection | undefined {
    return this.byWorkspace.get(workspaceId);
  }

  isConnected(workspaceId: string): boolean {
    return this.byWorkspace.get(workspaceId)?.registered === true;
  }

  send(conn: LiveConnection, type: ServerFrame["type"], payload: unknown): void {
    conn.seqOut += 1;
    const frame = {
      v: conn.protocolVersion,
      type,
      workspace_id: conn.workspaceId,
      connection_id: conn.connectionId,
      seq: conn.seqOut,
      sent_at: new Date().toISOString(),
      payload,
    };
    conn.ws.send(JSON.stringify(frame));
  }

  shutdown(workspaceId: string, reason: string): boolean {
    const conn = this.byWorkspace.get(workspaceId);
    if (!conn) return false;
    this.send(conn, "shutdown", { reason });
    return true;
  }

  signal(workspaceId: string, signal: "TERM" | "KILL"): boolean {
    const conn = this.byWorkspace.get(workspaceId);
    if (!conn) return false;
    this.send(conn, "signal", { signal });
    return true;
  }

  close(workspaceId: string): void {
    const conn = this.byWorkspace.get(workspaceId);
    if (!conn) {
      this.terminals.closeWorkspace(workspaceId);
      return;
    }
    this.dropPending(conn);
    this.terminals.closeWorkspace(workspaceId);
    this.byWorkspace.delete(workspaceId);
    try {
      conn.ws.close(1000, "workspace ended");
    } catch {
      // Already closed.
    }
  }

  prepareCheckpointArchive(workspaceId: string, payload: PrepareCheckpointArchive) {
    return this.archiveCheckpoints.prepare(this.byWorkspace.get(workspaceId), payload);
  }

  resolveCheckpointArchive(connection: LiveConnection, declaration: CheckpointPrepared) {
    this.archiveCheckpoints.prepared(connection, declaration);
  }

  prepareCheckpoint(workspaceId: string, operationId: string, deadlineMs: number): Promise<boolean> {
    const conn = this.byWorkspace.get(workspaceId);
    if (!conn?.registered || conn.protocolVersion < 2) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        conn.checkpoints.delete(operationId);
        resolve(false);
      }, deadlineMs);
      conn.checkpoints.set(operationId, { resolve, timer });
      this.send(conn, "prepare_checkpoint", {
        operation_id: operationId,
        deadline_ms: deadlineMs,
      });
    });
  }

  resolveCheckpoint(conn: LiveConnection, operationId: string, phase: "quiescing" | "quiesced" | "failed"): void {
    if (phase === "failed") this.archiveCheckpoints.failed(conn, operationId);
    const current = this.byWorkspace.get(conn.workspaceId);
    if (current !== conn || phase === "quiescing") return;
    const pending = conn.checkpoints.get(operationId);
    if (!pending) return;
    clearTimeout(pending.timer);
    conn.checkpoints.delete(operationId);
    pending.resolve(phase === "quiesced");
  }

  relay(workspaceId: string, request: Omit<ProxyRequest, "request_id">): Promise<ProxyResponse> {
    return bufferedRelay(this.byWorkspace.get(workspaceId), request, (conn, type, payload) =>
      this.send(conn, type, payload),
    );
  }

  relayExecutionCancel(workspaceId: string, request: Omit<ProxyRequest, "request_id">) {
    return bufferedRelay(
      this.byWorkspace.get(workspaceId),
      request,
      (conn, type, payload) => this.send(conn, type, payload),
      true,
    );
  }

  relayStream(
    workspaceId: string,
    request: Omit<ProxyRequest, "request_id">,
    maxResponseBytes: number,
    signal?: AbortSignal,
  ): Promise<RelayStreamResponse> {
    const conn = this.byWorkspace.get(workspaceId);
    const requestId = randomUUID();
    if (!conn?.registered || signal?.aborted) {
      return Promise.resolve({ request_id: requestId, headers: {}, error_code: "unreachable" });
    }
    if (conn.protocolVersion < STREAMING_MIN_PROTOCOL_VERSION) {
      return Promise.resolve({
        request_id: requestId,
        headers: {},
        error_code: "streaming_unsupported",
      });
    }
    if (ordinaryRelays(conn) >= MAX_INFLIGHT_RELAY) {
      return Promise.resolve({ request_id: requestId, headers: {}, error_code: "deadline" });
    }
    const response = this.relayStreams.open(conn, requestId, maxResponseBytes, request.deadline_ms, signal);
    this.send(conn, "proxy_request", { ...request, request_id: requestId });
    return response;
  }

  startRelayStream(conn: LiveConnection, payload: ProxyStreamStart): void {
    this.relayStreams.start(conn, payload);
  }

  pushRelayStreamChunk(conn: LiveConnection, payload: ProxyStreamChunk): void {
    this.relayStreams.push(conn, payload);
  }

  endRelayStream(conn: LiveConnection, payload: ProxyStreamEnd): void {
    this.relayStreams.end(conn, payload);
  }

  cancelRelayStream(
    workspaceId: string,
    requestId: string,
    reason: "downstream_closed" | "deadline" | "too_large" | "workspace_disconnected",
  ): void {
    const conn = this.byWorkspace.get(workspaceId);
    if (conn) {
      this.relayStreams.cancel(conn, requestId, reason, reason !== "downstream_closed");
    }
  }

  activeStreamCount(workspaceId: string): number {
    return this.byWorkspace.get(workspaceId)?.streams.size ?? 0;
  }

  openTerminal(
    workspaceId: string,
    sessionId: string,
    client: WSContext,
    reattach: boolean,
    rows: number,
    cols: number,
  ): void {
    const conn = this.byWorkspace.get(workspaceId);
    this.terminals.open(
      workspaceId,
      sessionId,
      client,
      reattach,
      rows,
      cols,
      conn?.registered ? (type, payload) => this.send(conn, type, payload) : null,
    );
  }

  terminalClientMessage(
    workspaceId: string,
    sessionId: string,
    client: WSContext,
    message: ClientTerminalMessage,
  ): void {
    const conn = this.byWorkspace.get(workspaceId);
    const bridge = this.terminals.client(workspaceId, sessionId, client);
    if (!conn?.registered || !bridge) return;
    this.terminals.clientMessage(bridge, message, (type, payload) => this.send(conn, type, payload));
  }

  detachTerminalClient(workspaceId: string, sessionId: string, client: WSContext): void {
    this.terminals.detachClient(workspaceId, sessionId, client);
  }

  terminalOpened(conn: LiveConnection, payload: TerminalOpened): void {
    if (this.byWorkspace.get(conn.workspaceId) === conn) {
      this.terminals.opened(conn.workspaceId, payload);
    }
  }

  terminalOutput(conn: LiveConnection, payload: TerminalOutput): void {
    if (this.byWorkspace.get(conn.workspaceId) === conn) {
      this.terminals.output(conn.workspaceId, payload);
    }
  }

  terminalClosed(conn: LiveConnection, payload: TerminalClosed): void {
    if (this.byWorkspace.get(conn.workspaceId) === conn) {
      this.terminals.closed(conn.workspaceId, payload);
    }
  }

  resumeTerminals(conn: LiveConnection): void {
    this.terminals.resume(conn.workspaceId, (type, payload) => this.send(conn, type, payload));
  }

  openAttachment(conn: LiveConnection, operationId: string): void {
    this.attachments.open(conn, operationId);
  }

  closeAttachment(conn: LiveConnection, operationId: string): void {
    this.attachments.close(conn, operationId);
  }

  // Delivers a supervisor attachment reply; ignores stale epochs and
  // operations the server is no longer waiting on.
  pushAttachment(conn: LiveConnection, event: AttachmentEvent): void {
    this.attachments.push(conn, event);
  }

  nextAttachment(conn: LiveConnection, operationId: string, timeoutMs: number): Promise<AttachmentEvent | null> {
    return this.attachments.next(conn, operationId, timeoutMs);
  }

  // Resolves a pending relay; ignores responses from stale epochs or after
  // the deadline already fired.
  resolveRelay(conn: LiveConnection, response: ProxyResponse): void {
    const current = this.byWorkspace.get(conn.workspaceId);
    if (current !== conn) return;
    const pending = conn.inflight.get(response.request_id);
    if (!pending) return;
    clearTimeout(pending.timer);
    conn.inflight.delete(response.request_id);
    pending.resolve(response);
  }

  disconnectRelays(conn: LiveConnection): void {
    if (this.byWorkspace.get(conn.workspaceId) !== conn) return;
    const wasRegistered = conn.registered;
    conn.registered = false;
    if (wasRegistered) this.terminals.disconnect(conn.workspaceId);
    this.previewSockets.drop(conn);
    for (const [id, pending] of conn.inflight) {
      clearTimeout(pending.timer);
      pending.resolve({ request_id: id, headers: {}, error_code: "unreachable" });
    }
    conn.inflight.clear();
    this.relayStreams.drop(conn);
  }

  private dropPending(conn: LiveConnection): void {
    this.disconnectRelays(conn);
    for (const pending of conn.checkpoints.values()) {
      clearTimeout(pending.timer);
      pending.resolve(false);
    }
    conn.checkpoints.clear();
    this.attachments.drop(conn);
    this.archiveCheckpoints.drop(conn);
  }
}
