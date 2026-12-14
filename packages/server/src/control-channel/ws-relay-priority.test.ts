import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { type AgentFrame, PROTOCOL_VERSION, type ServerFrame } from "@pstdio/pocketcoder-contracts";
import { createTestStoreFactory } from "@pstdio/pocketcoder-db/testing";
import type { WSContext } from "hono/ws";
import { LiveTurns } from "../conversations/live-turns";
import { authed, createTestBody, createTestServer, SERVER_TEST_PEPPER } from "../testing/test-server.test";
import { agentWsEvents } from "./ws-events";

const createStore = createTestStoreFactory();

async function connectedAgent() {
  const server = await createTestServer(await createStore(), { globalActiveWorkspaces: 0 });
  const created = await server.app.request(
    "/v1/workspaces",
    authed(server.token, {
      method: "POST",
      headers: { "idempotency-key": "relay-receipt-priority" },
      body: createTestBody(),
    }),
  );
  const { id } = (await created.json()) as { id: string };
  const workspace = await server.store.getWorkspace(id);
  if (!workspace) throw new Error("Workspace missing.");
  await server.store.transition(id, { from: ["queued"], to: "provisioning", at: new Date() });
  const registered = Promise.withResolvers<void>();
  const handling = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const sent = Promise.withResolvers<Extract<ServerFrame, { type: "proxy_request" }>["payload"]>();
  const socket = {
    send(data: string) {
      const frame = JSON.parse(data) as ServerFrame;
      if (frame.type === "registered_ack") registered.resolve();
      if (frame.type === "proxy_request") sent.resolve(frame.payload);
    },
    close() {},
  } as unknown as WSContext;
  const liveTurns = new LiveTurns(server.store);
  liveTurns.receive = async () => {
    handling.resolve();
    await release.promise;
  };
  const events = agentWsEvents({ ...server, pepper: SERVER_TEST_PEPPER, liveTurns })({
    get: () => ({ workspaceId: id, mode: "register", protocolVersion: PROTOCOL_VERSION }),
  });
  const registration = {
    v: PROTOCOL_VERSION,
    workspace_id: id,
    connection_id: randomUUID(),
    sent_at: new Date().toISOString(),
  } as const;
  const receive = (frame: AgentFrame) => events.onMessage?.({ data: JSON.stringify(frame) } as MessageEvent, socket);
  receive({
    ...registration,
    type: "registered",
    seq: 1,
    payload: {
      agent_version: "1.0.0",
      template: {
        name: workspace.templateSnapshot.name,
        version: workspace.templateSnapshot.version,
        digest: workspace.templateDigest,
      },
      services: [],
      pid: process.pid,
    },
  });
  await registered.promise;
  const close = () => events.onClose?.(new CloseEvent("close"), socket);
  return { server, id, close, receive, registration, sent, handling, release };
}

test.each([0, 1])("an exit with code %i survives an immediate socket close", async (code) => {
  const { server, id, close, receive, registration } = await connectedAgent();
  receive({ ...registration, type: "service_health", seq: 2, payload: { service: "agent", health: "healthy" } });
  receive({ ...registration, type: "process_state", seq: 3, payload: { phase: "exited", exit_code: code } });
  close();

  const deadline = Date.now() + 2000;
  let row = await server.store.getWorkspace(id);
  while (row && !row.terminalAt && Date.now() < deadline) {
    await Bun.sleep(10);
    row = await server.store.getWorkspace(id);
  }
  expect(row?.state).toBe(code === 0 ? "succeeded" : "failed");
  expect(row?.reasonCode).toBe(code === 0 ? "child_exit_success" : "child_exit_failure");
});

test.each(["reply", "disconnect"])("a relay settles on %s while an earlier state update is waiting", async (event) => {
  const { server, id, close, receive, registration, sent, handling, release } = await connectedAgent();
  try {
    const result = server.hub.relay(id, {
      service: "session",
      method: "POST",
      path: "/executions/lookup",
      query: {},
      headers: {},
      deadline_ms: 5000,
    });
    const request = await sent.promise;
    receive({
      ...registration,
      type: "conversation_message",
      seq: 2,
      payload: {
        message_id: "agentapi:1",
        role: "user",
        content: "Turn began",
        occurred_at: new Date().toISOString(),
        metadata: {},
        identity: {
          schema: "pocketcoder.conversation/v2",
          authority: "external",
          conversation_id: id,
          request_id: randomUUID(),
          turn_id: randomUUID(),
          request_fingerprint: "a".repeat(64),
          event_id: randomUUID(),
          message_id: "agentapi:1",
          sequence: 1,
          revision: 1,
        },
      },
    });
    await handling.promise;
    if (event === "disconnect") {
      const messages: unknown[] = [];
      const client = { send: (data: string) => messages.push(JSON.parse(data)) } as unknown as WSContext;
      server.hub.openTerminal(id, randomUUID(), client, false, 24, 80);
      close();
      expect(messages).toEqual([{ type: "status", state: "reconnecting" }]);
      expect(await Promise.race([result, Bun.sleep(750).then(() => null)])).toMatchObject({
        error_code: "unreachable",
      });
      const deadline = Date.now() + 1000;
      while (!(await server.store.getWorkspace(id))?.disconnectedAt && Date.now() < deadline) await Bun.sleep(10);
      expect((await server.store.getWorkspace(id))?.disconnectedAt).toBeInstanceOf(Date);
      release.resolve();
      const until = Date.now() + 2000;
      while (server.hub.get(id) && Date.now() < until) await Bun.sleep(10);
      expect(server.hub.get(id)).toBeUndefined();
      expect(messages).toHaveLength(1);
      return;
    }
    receive({
      ...registration,
      type: "proxy_response",
      seq: 3,
      payload: { request_id: request.request_id, status: 200, headers: {} },
    });
    expect(await Promise.race([result, Bun.sleep(750).then(() => null)])).toMatchObject({ status: 200 });
  } finally {
    close();
    const connected = server.hub.isConnected(id);
    release.resolve();
    expect(connected).toBe(false);
  }
});

test("a stale close cannot start disconnect grace for a newer epoch", async () => {
  const { server, id, close } = await connectedAgent();
  const connection = server.hub.get(id);
  if (!connection) throw new Error("Missing connection");
  await server.store.updateWorkspace(id, { connectionEpoch: connection.epoch + 1 }, new Date());
  await server.store.updateWorkspace(id, { disconnectedAt: new Date() }, new Date(), connection.epoch);
  expect((await server.store.getWorkspace(id))?.disconnectedAt).toBeNull();
  close();
});
