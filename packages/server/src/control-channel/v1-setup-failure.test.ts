import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { type AgentFrame, PROTOCOL_VERSION } from "@pstdio/pocketcoder-contracts";
import { executionFixture } from "@pstdio/pocketcoder-db/testing";
import type { WSContext } from "hono/ws";
import { createTestServer, SERVER_TEST_PEPPER } from "../testing/test-server.test";
import { handleConnectedFrame } from "./ws-frame-handler";

// A v1 supervisor reports a failed setup step, such as its source checkout, before it exits.
// The workspace must fail with that cause, not as a lost provider once the process is gone.
test.each([
  ["source-checkout", "source_resolution_failed"],
  ["writable-memory-preflight", "setup_failed"],
] as const)("a v1 workspace whose %s step fails ends with %s", async (step, reason) => {
  const f = await executionFixture(
    (source) => {
      source.spec.network = { mode: "unrestricted" };
    },
    { ready: false },
  );
  const server = await createTestServer(f.store, { globalActiveWorkspaces: 0 });
  try {
    const socket = { send() {}, close() {} } as unknown as WSContext;
    const connection = server.hub.attach(f.id, randomUUID(), 1, socket, PROTOCOL_VERSION);
    const frame = {
      v: PROTOCOL_VERSION,
      workspace_id: f.id,
      connection_id: connection.connectionId,
      seq: 1,
      sent_at: new Date().toISOString(),
      type: "process_state",
      payload: { phase: "exited", exit_code: 78, setup_step: step },
    } as AgentFrame;
    await handleConnectedFrame({ ...server, pepper: SERVER_TEST_PEPPER }, connection, socket, frame, () => {});
    await server.scheduler.drain();
    const row = await f.store.getWorkspace(f.id);
    expect(row?.state).toBe("failed");
    expect(row?.reasonCode).toBe(reason);
  } finally {
    server.hub.close(f.id);
    await f.dispose();
  }
});
