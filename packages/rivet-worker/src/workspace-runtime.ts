// One workspace inside a Rivet actor. It plays the supervisor's part on the control channel:
// register, hold the workspace's credential leases, report readiness, answer execution requests and
// stop on shutdown. Turns run in one agentOS sandbox; the producer journal lives in the actor's database.
import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import {
  type AgentFrame,
  type AgentSandboxSpec,
  type ExecSpec,
  HEADER_PROTOCOL,
  HEADER_RECONNECT,
  HEADER_WORKSPACE,
  PROTOCOL_VERSION,
  ProviderInputSchema,
  type ServerFrame,
  ServerFrameSchema,
} from "@pstdio/pocketcoder-contracts";
import {
  AgentConnection,
  echoRunner,
  SessionProducer,
  SupervisorProxy,
  sessionFetch,
  WorkspaceCredentials,
} from "@pstdio/pocketcoder-supervisor/embedded";
import { modelGatewayOf } from "./pi/model-gateway";
import { openPiRunner } from "./pi/pi-runner";
import { openSandbox, type WorkspaceSandbox } from "./sandbox/agentos-sandbox";
import { sqliteJournal } from "./storage/sqlite-journal";

// "closed" means Rivet is already stopping the actor: it is being destroyed or moving to another worker.
type EndReason = "shutdown" | "registration_failed" | "deadline" | "credentials_expired" | "closed";

const HEARTBEAT_MS = 15_000;

type RuntimeOptions = { db: SqliteDatabase; sandbox?: AgentSandboxSpec; loopbackPorts?: number[] };

export async function startWorkspaceRuntime(raw: unknown, { db, sandbox, loopbackPorts }: RuntimeOptions) {
  const input = ProviderInputSchema.parse(raw);
  const journal = await sqliteJournal(db);
  const workspace = await openSandbox(sandbox, { loopbackPorts });
  let session: Awaited<ReturnType<typeof openSession>> | null = null;
  let starting: Promise<boolean> | undefined;
  let exec: ExecSpec | null = null;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let reconnect: string | undefined;
  let stopped = false;
  let stopping: Promise<void> | undefined;
  let finish!: (reason: EndReason) => void;
  const ended = new Promise<EndReason>((resolve) => {
    finish = resolve;
  });

  const connection = new AgentConnection(input, {
    services: () => Object.keys(exec?.services ?? {}),
    onMessage: (message) => void handle(message),
    onRegistrationFailure: () => void stop("registration_failed"),
    onDisconnect: () => {
      void proxy.closeAll();
      void endIfRefused();
    },
    isStopped: () => stopped,
  });
  const send = (type: AgentFrame["type"], payload: unknown) => connection.send(type, payload);
  const credentials = new WorkspaceCredentials(
    {
      send: (message) => send(message.type, message.payload),
      expired: () => void stop("credentials_expired"),
      // Nothing from the sandbox is streamed as logs, so there is no log output to redact.
      addSecret() {},
    },
    workspace.leaseFiles,
  );
  const proxy = new SupervisorProxy({
    exec: () => exec,
    isQuiescing: () => stopped,
    send,
    // Actors share one worker process, so the session service answers in-process, not on its port.
    fetch: (url, init) => {
      if (!session) return Promise.resolve(new Response(null, { status: 503 }));
      return session.serve(new Request(String(url), init));
    },
  });

  // The session service runs in this process, so it is healthy as soon as the producer exists.
  function reportReady(current: ExecSpec) {
    for (const service of Object.keys(current.services)) send("service_health", { service, health: "healthy" });
    send("runtime_ready", { incarnationId: current.workload?.incarnationId });
  }

  async function registered(frame: Extract<ServerFrame, { type: "registered_ack" }>) {
    connection.setEpoch(frame.payload.epoch);
    try {
      await credentials.install(frame.payload.credentials, { reconcileSessions: true });
      if (stopped) return;
      if (frame.payload.reconnect_credential) {
        reconnect = frame.payload.reconnect_credential;
        connection.setReconnectCredential(reconnect);
      }
      exec ??= frame.payload.exec;
      const current = exec;
      if (!session) {
        starting ??= (async () => {
          if (!(await installPackages()) || stopped) return false;
          const opened = await openSession(current, { db, journal, workspace, send, sandbox });
          if (stopped) {
            await opened.producer.shutdown();
            await opened.close();
          } else {
            session = opened;
          }
          return true;
        })();
        const installed = await starting;
        if (stopped) return;
        if (!installed) return stop("shutdown");
      }
    } catch {
      return stop("registration_failed");
    }
    heartbeat ??= setInterval(() => send("heartbeat", { child: "waiting" }), HEARTBEAT_MS);
    if (exec) reportReady(exec);
  }

  async function handle(message: string) {
    const parsed = ServerFrameSchema.safeParse(JSON.parse(message));
    if (!parsed.success) return;
    const frame = parsed.data;
    switch (frame.type) {
      case "registered_ack":
        return registered(frame);
      case "credential_install":
        return credentials.installSession(frame.payload.credentials).catch(() => {});
      case "credential_renewed":
        return credentials.renewed(frame.payload);
      case "credential_installed_ack":
        return credentials.confirmed(frame.payload);
      case "credential_remove":
        return credentials.removeSession(frame.payload.session_id);
      case "proxy_request":
      case "proxy_stream_ack":
      case "proxy_stream_cancel":
      case "preview_socket":
        return proxy.handle(frame);
      case "health_probe":
        return send("service_health", { service: frame.payload.service, health: "healthy" });
      case "signal":
      case "shutdown":
        return stop("shutdown");
    }
  }

  // A package that cannot be installed as pinned fails the workspace with its cause, like a failed
  // setup step on a VM, instead of leaving the controller to find it lost later.
  async function installPackages() {
    try {
      await workspace.install();
      return true;
    } catch (error) {
      const detail = (error instanceof Error ? error.message : String(error)).slice(0, 512);
      send("process_state", { phase: "exited", setup_step: "packages", detail });
      return false;
    }
  }

  // The socket cannot tell a refused reconnect from a network failure, so the connection retries
  // forever. Asking over plain HTTP shows a refusal: the controller answers 401 only when it will
  // never take this workspace back, for example after it ended the workspace or was restored from
  // a backup older than it. An unreachable controller is not a refusal.
  async function endIfRefused() {
    if (!reconnect || stopped) return;
    const url = `${input.server_url.replace(/\/$/, "")}/v1/agent/connect`;
    const headers = {
      [HEADER_PROTOCOL]: String(PROTOCOL_VERSION),
      [HEADER_WORKSPACE]: input.workspace_id,
      [HEADER_RECONNECT]: reconnect,
    };
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(5000) }).catch(() => null);
    await response?.body?.cancel();
    if (response?.status === 401) await stop("registration_failed");
  }

  function stop(reason: EndReason) {
    if (stopping) return stopping;
    stopped = true;
    clearInterval(heartbeat);
    stopping = (async () => {
      try {
        await starting?.catch(() => {});
        await session?.producer.shutdown();
      } finally {
        await Promise.allSettled([proxy.closeAll(), credentials.stop(), session?.close()]);
        try {
          await workspace.dispose();
        } finally {
          connection.close();
          finish(reason);
        }
      }
    })();
    return stopping;
  }

  connection.connect();
  return { ended, stop, workspace };
}

// The template's session service names its runner as the last word of its command, as the installed
// worker's descriptor pins it: "echo" for the fixture producer, "pi" for Pi in the sandbox.
async function openSession(
  exec: ExecSpec,
  deps: {
    db: SqliteDatabase;
    journal: Awaited<ReturnType<typeof sqliteJournal>>;
    workspace: WorkspaceSandbox;
    send: (type: AgentFrame["type"], payload: unknown) => boolean;
    sandbox?: AgentSandboxSpec;
  },
) {
  const [service] = Object.values(exec.workload?.infrastructure ?? {});
  // The packages' environment reaches every command the agent runs, so a CLI finds its API and token.
  const shellEnv = Object.assign({}, ...(deps.sandbox?.packages ?? []).map((pkg) => pkg.env));
  const pi =
    service?.command.at(-1) === "pi"
      ? await openPiRunner(deps.db, deps.workspace, modelGatewayOf(service.env), shellEnv)
      : null;
  const producer = new SessionProducer(deps.journal, pi?.run ?? echoRunner, (message) =>
    deps.send("conversation_message", message),
  );
  return { producer, serve: sessionFetch(producer), close: async () => pi?.close() };
}
