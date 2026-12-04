import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  type AgentFrame,
  digestOf,
  PROTOCOL_VERSION,
  parseWorkloadTemplate,
  type ServerFrame,
  waitingExecSpec,
  workloadSnapshotOf,
} from "@pstdio/pocketcoder-contracts";
import { startWorkspaceRuntime } from "./workspace-runtime";

const uuid = () => crypto.randomUUID();

// A controller stand-in that speaks the control channel and records every frame.
async function controller() {
  const workspaceId = uuid();
  const incarnationId = `actor@${Date.now()}`;
  const template = await Bun.file(resolve(import.meta.dir, "../../../examples/templates/fixture-echo.json")).json();
  const exec = waitingExecSpec(workloadSnapshotOf(parseWorkloadTemplate(template)), incarnationId, "create");
  const frames: AgentFrame[] = [];
  const headers: Headers[] = [];
  let socket: { send(raw: string): unknown } | null = null;
  let seq = 0;
  const send = (type: ServerFrame["type"], payload: unknown) =>
    socket?.send(
      JSON.stringify({
        v: PROTOCOL_VERSION,
        workspace_id: workspaceId,
        connection_id: frames.at(-1)?.connection_id,
        seq: ++seq,
        sent_at: new Date().toISOString(),
        type,
        payload,
      }),
    );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      headers.push(request.headers);
      if (server.upgrade(request)) return;
      return new Response(null, { status: 404 });
    },
    websocket: {
      message(ws, raw) {
        const frame = JSON.parse(String(raw)) as AgentFrame;
        frames.push(frame);
        socket = ws;
        if (frame.type === "registered")
          send("registered_ack", {
            epoch: 1,
            reconnect_credential: "reconnect",
            limits: { max_frame_bytes: 1048576, max_inflight_relay: 8, log_chunk_bytes: 65536, heartbeat_seconds: 15 },
            exec,
          });
      },
    },
  });
  const waitFor = async (predicate: () => boolean) => {
    const deadline = Date.now() + 4000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`Timed out: ${JSON.stringify(frames.map((f) => f.type))}`);
      await Bun.sleep(10);
    }
  };
  const input = {
    workspace_id: workspaceId,
    server_url: `http://127.0.0.1:${server.port}`,
    registration_secret: "single-use",
    template_name: template.metadata.name,
    template_version: "1.0.0",
    template_digest: digestOf("template"),
    launch_mode: "create" as const,
  };
  return { workspaceId, incarnationId, frames, headers, send, waitFor, input, close: () => server.stop(true) };
}

function accept(workspaceId: string, incarnationId: string, message: string) {
  const execution = { workspaceId, incarnationId, owner: "conversation-request" as const, requestId: uuid() };
  const inputs = { workspaceId, incarnationId, objects: [] };
  const facts = {
    execution,
    callerPrincipalId: uuid(),
    templateDigest: digestOf("template"),
    adapterDigest: digestOf("adapter"),
    operation: "message",
    input: { message },
    inputs: { ...inputs, digest: digestOf(inputs) },
    bindingSetDigest: digestOf([]),
  };
  return {
    acceptance: { ...facts, fingerprint: digestOf(facts) },
    conversationIdentity: {
      schema: "pocketcoder.conversation/v2" as const,
      authority: "external" as const,
      conversation_id: uuid(),
      request_id: uuid(),
      turn_id: execution.requestId,
      request_fingerprint: digestOf(facts).slice(7),
    },
  };
}

test("an actor's workspace registers, reports ready and answers a turn in-process", async () => {
  const c = await controller();
  const runtime = await startWorkspaceRuntime(c.input);
  try {
    await c.waitFor(() => c.frames.some((frame) => frame.type === "runtime_ready"));
    expect(c.headers[0]?.get("x-pocketcoder-registration")).toBe("single-use");
    expect(c.frames.find((frame) => frame.type === "runtime_ready")?.payload).toEqual({
      incarnationId: c.incarnationId,
    });
    expect(c.frames.find((frame) => frame.type === "service_health")?.payload).toEqual({
      service: "session",
      health: "healthy",
    });

    const requestId = uuid();
    c.send("proxy_request", {
      request_id: requestId,
      service: "session",
      method: "POST",
      path: "/executions/accept",
      query: {},
      headers: { "content-type": "application/json" },
      body_b64: Buffer.from(JSON.stringify(accept(c.workspaceId, c.incarnationId, "hi"))).toString("base64"),
      deadline_ms: 5000,
    });
    await c.waitFor(() =>
      c.frames.some(
        (frame) => frame.type === "conversation_message" && JSON.stringify(frame.payload).includes("echo: hi"),
      ),
    );
    const reply = c.frames.find(
      (frame): frame is Extract<AgentFrame, { type: "proxy_response" }> =>
        frame.type === "proxy_response" && frame.payload.request_id === requestId,
    );
    expect(reply?.payload.status).toBe(200);

    expect(existsSync(runtime.journal)).toBe(true);
    c.send("shutdown", { reason: "test" });
    expect(await runtime.ended).toBe("shutdown");
    expect(existsSync(runtime.journal)).toBe(false);
  } finally {
    await runtime.stop("closed");
    await c.close();
  }
});

test("an actor whose registration is refused ends instead of retrying", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null, { status: 401 }) });
  const runtime = await startWorkspaceRuntime({
    workspace_id: uuid(),
    server_url: `http://127.0.0.1:${server.port}`,
    registration_secret: "used",
    template_digest: digestOf("template"),
  });
  try {
    expect(await runtime.ended).toBe("registration_failed");
  } finally {
    await server.stop(true);
  }
});
