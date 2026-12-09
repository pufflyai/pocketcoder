import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { type AgentFrame, PROTOCOL_VERSION, type ServerFrame } from "@pstdio/pocketcoder-contracts";
import { createTestStoreFactory } from "@pstdio/pocketcoder-db/testing";
import type { WSContext } from "hono/ws";
import { LiveTurns } from "../conversations/live-turns";
import { authed, createTestBody, createTestServer, SERVER_TEST_PEPPER } from "../testing/test-server.test";
import { agentWsEvents } from "./ws-events";

const createStore = createTestStoreFactory();

test("a buffered relay reply settles while an earlier state update is waiting", async () => {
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
    receive({
      ...registration,
      type: "proxy_response",
      seq: 3,
      payload: { request_id: request.request_id, status: 200, headers: {} },
    });
    expect(await Promise.race([result, Bun.sleep(750).then(() => null)])).toMatchObject({ status: 200 });
  } finally {
    release.resolve();
    events.onClose?.(new CloseEvent("close"), socket);
  }
});
