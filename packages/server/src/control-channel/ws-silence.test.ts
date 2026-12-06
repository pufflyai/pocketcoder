import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { digestOpaque } from "@pstdio/pocketcoder-auth";
import { HEADER_PROTOCOL, HEADER_RECONNECT, HEADER_WORKSPACE, PROTOCOL_VERSION } from "@pstdio/pocketcoder-contracts";
import { executionFixture, serviceExecutionTemplate } from "@pstdio/pocketcoder-db/testing";
import { DockerDriver } from "@pstdio/pocketcoder-drivers";
import { DEFAULT_LIMITS } from "@pstdio/pocketcoder-runtime-core";
import { buildServer } from "../app";

// A frozen or cut-off worker keeps its socket open but sends nothing. Without this, the controller
// would wait for it forever and never replace its workspace.
test("a registered connection that stops sending frames is closed and its workspace marked disconnected", async () => {
  const f = await executionFixture(serviceExecutionTemplate);
  const controller = buildServer({
    store: f.store,
    driver: new DockerDriver(),
    limits: DEFAULT_LIMITS,
    pepper: "silence-test",
    workspaceServerUrl: "http://127.0.0.1:0",
  });
  await f.store.updateWorkspace(f.id, { reconnectDigest: digestOpaque("silence-test", "reconnect") }, new Date());
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: controller.agentApp.fetch,
    websocket: controller.websocket,
  });
  const row = await f.store.getWorkspace(f.id);
  if (!row) throw new Error("Workspace missing");
  const socket = new WebSocket(`${server.url.toString().replace("http:", "ws:")}v1/agent/connect`, {
    headers: { [HEADER_PROTOCOL]: String(PROTOCOL_VERSION), [HEADER_WORKSPACE]: f.id, [HEADER_RECONNECT]: "reconnect" },
  } as unknown as string[]);
  const closed = new Promise<void>((resolve) => {
    socket.onclose = () => resolve();
  });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () =>
        socket.send(
          JSON.stringify({
            v: PROTOCOL_VERSION,
            type: "registered",
            workspace_id: f.id,
            connection_id: randomUUID(),
            seq: 0,
            sent_at: new Date().toISOString(),
            payload: {
              agent_version: "silence-test",
              template: { name: "fixture", version: "1.0.0", digest: row.templateDigest },
              services: [],
              pid: 1,
            },
          }),
        );
      socket.onerror = () => reject(new Error("Control socket failed"));
      socket.onmessage = (event) => {
        if (JSON.parse(String(event.data)).type === "registered_ack") resolve();
      };
    });
    expect(controller.hub.isConnected(f.id)).toBe(true);
    // A connection heard from recently stays.
    expect(controller.hub.closeSilent(new Date())).toEqual([]);
    expect(controller.hub.isConnected(f.id)).toBe(true);

    // Three missed heartbeats later it is closed, and the workspace starts its disconnect grace.
    expect(controller.hub.closeSilent(new Date(Date.now() + 46_000))).toEqual([f.id]);
    await closed;
    for (let tries = 0; !(await f.store.getWorkspace(f.id))?.disconnectedAt && tries < 100; tries++)
      await Bun.sleep(20);
    expect((await f.store.getWorkspace(f.id))?.disconnectedAt).not.toBeNull();
    expect(controller.hub.isConnected(f.id)).toBe(false);
  } finally {
    socket.close();
    await server.stop(true);
    await f.dispose();
  }
});
