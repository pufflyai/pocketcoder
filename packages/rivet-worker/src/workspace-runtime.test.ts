import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import {
  type AgentFrame,
  digestOf,
  type ExecSpec,
  PROTOCOL_VERSION,
  parseWorkloadTemplate,
  type ServerFrame,
  type WorkspaceCredential,
  waitingExecSpec,
  workloadSnapshotOf,
} from "@pstdio/pocketcoder-contracts";
import { servePackage } from "./testing/agentos-package";
import { acceptRequest } from "./testing/requests";
import { startWorkspaceRuntime } from "./workspace-runtime";

const uuid = () => crypto.randomUUID();

// A controller stand-in that speaks the control channel and records every frame.
async function controller(credentials: WorkspaceCredential[] = [], configure?: (exec: ExecSpec) => void) {
  const workspaceId = uuid();
  const incarnationId = `actor@${Date.now()}`;
  const template = await Bun.file(resolve(import.meta.dir, "../../../examples/templates/fixture-echo.json")).json();
  const exec = waitingExecSpec(workloadSnapshotOf(parseWorkloadTemplate(template)), incarnationId, "create");
  configure?.(exec);
  const frames: AgentFrame[] = [];
  const headers: Headers[] = [];
  let socket: { send(raw: string): unknown; close(): void } | null = null;
  // Once set, the stand-in refuses this workspace, like a controller restored from an older backup.
  let refused = false;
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
      if (refused) return new Response(null, { status: 401 });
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
            credentials,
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
  const refuse = () => {
    refused = true;
    socket?.close();
  };
  return { workspaceId, incarnationId, frames, headers, send, waitFor, input, refuse, close: () => server.stop(true) };
}

// The actor's database: a file here, the actor's storage on the Engine.
async function actorDatabase() {
  const directory = await mkdtemp(join(tmpdir(), "pc-rivet-runtime-"));
  const db = await openNodeSqliteDatabase(join(directory, "actor.sqlite"));
  return {
    db,
    close: async () => {
      await db.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test("an actor's workspace registers, reports ready and answers a turn in-process", async () => {
  const c = await controller();
  const storage = await actorDatabase();
  const runtime = await startWorkspaceRuntime(c.input, storage);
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
      body_b64: Buffer.from(JSON.stringify(acceptRequest(c.workspaceId, c.incarnationId, "hi"))).toString("base64"),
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

    // The journal is in the actor's database, not on the worker's disk.
    expect(await storage.db.get("SELECT count(*) AS n FROM producer_journal")).toEqual({ n: 1 });
    c.send("shutdown", { reason: "test" });
    expect(await runtime.ended).toBe("shutdown");
  } finally {
    await runtime.stop("closed");
    await c.close();
    await storage.close();
  }
});

test("the actor ends when its registered session cannot initialize", async () => {
  const c = await controller([], (exec) => {
    const service = Object.values(exec.workload?.infrastructure ?? {})[0];
    if (!service) throw new Error("Missing session fixture");
    service.command = [...service.command.slice(0, -1), "pi"];
  });
  const storage = await actorDatabase();
  const runtime = await startWorkspaceRuntime(c.input, storage);
  try {
    const result = await Promise.race([runtime.ended, Bun.sleep(2000).then(() => "still running")]);
    expect(result).toBe("registration_failed");
    expect(c.frames.some((frame) => frame.type === "runtime_ready")).toBe(false);
  } finally {
    await runtime.stop("closed");
    await c.close();
    await storage.close();
  }
});

test("an actor's workspace writes credential leases into its sandbox and removes them on revoke", async () => {
  const lease = (path: string, credential: string, sessionId?: string): WorkspaceCredential => ({
    lease_id: uuid(),
    path,
    credential,
    expires_at: new Date(Date.now() + 600_000).toISOString(),
    purpose: "runtime-issuer",
    ...(sessionId ? { session_id: sessionId } : {}),
  });
  const workspaceLease = lease("/run/pocketcoder/secrets/leases/model-gateway", "workspace-lease");
  const c = await controller([workspaceLease]);
  const storage = await actorDatabase();
  const runtime = await startWorkspaceRuntime(c.input, storage);
  const { sandbox } = runtime.workspace;
  const text = async (path: string) => new TextDecoder().decode(await sandbox.readFile(path));
  try {
    await c.waitFor(() => c.frames.some((frame) => frame.type === "runtime_ready"));
    expect(await text(workspaceLease.path)).toBe("workspace-lease");

    const sessionId = uuid();
    const sessionLease = lease(
      `/run/pocketcoder/secrets/leases/sessions/${sessionId}/model-gateway`,
      "session-lease",
      sessionId,
    );
    c.send("credential_install", { credentials: [sessionLease] });
    await c.waitFor(() => c.frames.some((frame) => frame.type === "credential_install_ack"));
    expect(c.frames.find((frame) => frame.type === "credential_install_ack")?.payload).toEqual({
      lease_ids: [sessionLease.lease_id],
    });
    expect(await text(sessionLease.path)).toBe("session-lease");

    c.send("credential_remove", { session_id: sessionId });
    await c.waitFor(() => c.frames.some((frame) => frame.type === "credential_remove_ack"));
    await runtime.workspace.leaseFiles.close();
    expect(await sandbox.exists(sessionLease.path)).toBe(false);
    expect(await text(workspaceLease.path)).toBe("workspace-lease");
  } finally {
    await runtime.stop("closed");
    await c.close();
    await storage.close();
  }
});

test("an actor whose registration is refused ends instead of retrying", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null, { status: 401 }) });
  const storage = await actorDatabase();
  const runtime = await startWorkspaceRuntime(
    {
      workspace_id: uuid(),
      server_url: `http://127.0.0.1:${server.port}`,
      registration_secret: "used",
      template_digest: digestOf("template"),
    },
    storage,
  );
  try {
    expect(await runtime.ended).toBe("registration_failed");
  } finally {
    await server.stop(true);
    await storage.close();
  }
});

test("an actor whose controller no longer knows its workspace ends instead of reconnecting forever", async () => {
  const c = await controller();
  const storage = await actorDatabase();
  const runtime = await startWorkspaceRuntime(c.input, storage);
  try {
    await c.waitFor(() => c.frames.some((frame) => frame.type === "runtime_ready"));
    c.refuse();
    const ended = await Promise.race([runtime.ended, Bun.sleep(8000).then(() => "still reconnecting")]);
    expect(ended).toBe("registration_failed");
  } finally {
    await runtime.stop("closed");
    await c.close();
    await storage.close();
  }
});

test("an actor's workspace installs its template's packages before it reports ready", async () => {
  const cli = await servePackage("stand-in-cli", "1.0.0", { "stand-in": 'console.log("stand-in 1.0.0")' });
  const c = await controller();
  const storage = await actorDatabase();
  const sandbox = { network: { mode: "unrestricted" as const }, packages: [cli.declaration] };
  const runtime = await startWorkspaceRuntime(c.input, { ...storage, sandbox });
  try {
    await c.waitFor(() => c.frames.some((frame) => frame.type === "runtime_ready"));
    const ran = await runtime.workspace.sandbox.exec("stand-in", { cwd: "/workspace" });
    expect(ran.stdout.trim()).toBe("stand-in 1.0.0");
  } finally {
    await runtime.stop("closed");
    await c.close();
    await storage.close();
    await cli.close();
  }
}, 30_000);

// The controller fails the workspace with a setup cause instead of waiting to find it lost.
test("an actor's workspace whose package does not match its pin ends with a setup failure", async () => {
  const cli = await servePackage("stand-in-cli", "1.0.0", { "stand-in": 'console.log("stand-in")' });
  const c = await controller();
  const storage = await actorDatabase();
  const pinned = { ...cli.declaration, digest: `sha256:${"0".repeat(64)}` };
  const runtime = await startWorkspaceRuntime(c.input, {
    ...storage,
    sandbox: { network: { mode: "unrestricted" }, packages: [pinned] },
  });
  try {
    expect(await runtime.ended).toBe("shutdown");
    const failed = c.frames.find((frame) => frame.type === "process_state");
    expect(failed?.payload).toMatchObject({ phase: "exited", setup_step: "packages" });
    expect(c.frames.some((frame) => frame.type === "runtime_ready")).toBe(false);
  } finally {
    await runtime.stop("closed");
    await c.close();
    await storage.close();
    await cli.close();
  }
}, 30_000);
