// One workspace inside a Rivet actor. It plays the supervisor's part on the control channel:
// register, report readiness, answer execution requests and stop on shutdown.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentFrame,
  type ExecSpec,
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
} from "@pstdio/pocketcoder-supervisor/embedded";

// "closed" means Rivet is already stopping the actor: it is being destroyed or moving to another worker.
type EndReason = "shutdown" | "registration_failed" | "deadline" | "closed";

const HEARTBEAT_MS = 15_000;

export async function startWorkspaceRuntime(raw: unknown) {
  const input = ProviderInputSchema.parse(raw);
  // Step 2 keeps the producer journal on the worker's disk. Actors can move between workers,
  // so PC-223 step 3 moves it into actor storage.
  const journal = await mkdtemp(join(tmpdir(), "pc-rivet-workspace-"));
  const producer = new SessionProducer(join(journal, "requests"), echoRunner, (message) =>
    send("conversation_message", message),
  );
  const serve = sessionFetch(producer);
  let exec: ExecSpec | null = null;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  let finish!: (reason: EndReason) => void;
  const ended = new Promise<EndReason>((resolve) => {
    finish = resolve;
  });

  const connection = new AgentConnection(input, {
    services: () => Object.keys(exec?.services ?? {}),
    onMessage: (message) => void handle(message),
    onRegistrationFailure: () => void stop("registration_failed"),
    onDisconnect: () => void proxy.closeAll(),
    isStopped: () => stopped,
  });
  const send = (type: AgentFrame["type"], payload: unknown) => connection.send(type, payload);
  const proxy = new SupervisorProxy({
    exec: () => exec,
    isQuiescing: () => stopped,
    send,
    // Actors share one worker process, so the session service answers in-process, not on its port.
    fetch: (url, init) => serve(new Request(String(url), init)),
  });

  // The session service runs in this process, so it is healthy as soon as the producer exists.
  function reportReady(current: ExecSpec) {
    for (const service of Object.keys(current.services)) send("service_health", { service, health: "healthy" });
    send("runtime_ready", { incarnationId: current.workload?.incarnationId });
  }

  function registered(frame: Extract<ServerFrame, { type: "registered_ack" }>) {
    connection.setEpoch(frame.payload.epoch);
    if (frame.payload.reconnect_credential) connection.setReconnectCredential(frame.payload.reconnect_credential);
    exec ??= frame.payload.exec;
    heartbeat ??= setInterval(() => send("heartbeat", { child: "waiting" }), HEARTBEAT_MS);
    reportReady(exec);
  }

  async function handle(message: string) {
    const parsed = ServerFrameSchema.safeParse(JSON.parse(message));
    if (!parsed.success) return;
    const frame = parsed.data;
    switch (frame.type) {
      case "registered_ack":
        return registered(frame);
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

  async function stop(reason: EndReason) {
    if (stopped) return;
    stopped = true;
    clearInterval(heartbeat);
    await producer.shutdown();
    await proxy.closeAll();
    connection.close();
    await rm(journal, { recursive: true, force: true });
    finish(reason);
  }

  connection.connect();
  return { journal, ended, stop };
}
