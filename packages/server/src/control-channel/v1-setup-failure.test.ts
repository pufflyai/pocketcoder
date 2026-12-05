import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { type AgentFrame, PROTOCOL_VERSION } from "@pstdio/pocketcoder-contracts";
import { executionFixture } from "@pstdio/pocketcoder-db/testing";
import type { WSContext } from "hono/ws";
import { createTestServer, SERVER_TEST_PEPPER } from "../testing/test-server.test";
import { handleConnectedFrame } from "./ws-frame-handler";

async function setupFailure(step: string) {
  const f = await executionFixture(
    (source) => {
      source.spec.network = { mode: "unrestricted" };
    },
    { ready: false },
  );
  const server = await createTestServer(f.store, { globalActiveWorkspaces: 0 });
  const sent: string[] = [];
  const socket = {
    send: (raw: string) => sent.push(JSON.parse(raw).type),
    close() {},
  } as unknown as WSContext;
  const connection = server.hub.attach(f.id, randomUUID(), 1, socket, PROTOCOL_VERSION);
  connection.registered = true;
  const frame = {
    v: PROTOCOL_VERSION,
    workspace_id: f.id,
    connection_id: connection.connectionId,
    seq: 1,
    sent_at: new Date().toISOString(),
    type: "process_state",
    payload: { phase: "exited", exit_code: 78, setup_step: step },
  } as AgentFrame;
  return {
    f,
    server,
    sent,
    report: () => handleConnectedFrame({ ...server, pepper: SERVER_TEST_PEPPER }, connection, socket, frame, () => {}),
    async dispose() {
      server.hub.close(f.id);
      await f.dispose();
    },
  };
}

// A v1 supervisor reports a failed setup step, such as its source checkout, before it exits.
// The workspace must fail with that cause, not as a lost provider once the process is gone.
test.each([
  ["source-checkout", "source_resolution_failed"],
  ["writable-memory-preflight", "setup_failed"],
] as const)("a v1 workspace whose %s step fails ends with %s", async (step, reason) => {
  const t = await setupFailure(step);
  try {
    await t.report();
    await t.server.scheduler.drain();
    const row = await t.f.store.getWorkspace(t.f.id);
    expect(row?.state).toBe("failed");
    expect(row?.reasonCode).toBe(reason);
  } finally {
    await t.dispose();
  }
});

// Stopping the provider takes a while. The runtime is gone by then, so a sweep in that window
// sees a lost provider. The reported cause must already be recorded and must not change.
test("the reported setup cause wins over a provider lost while cleanup runs", async () => {
  const t = await setupFailure("source-checkout");
  try {
    let stopping!: () => void;
    const stopped = new Promise<void>((resolve) => {
      stopping = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    t.server.driver.stop = async () => {
      stopping();
      await gate;
    };
    const reported = t.report();
    await stopped;
    await t.server.scheduler.sweep();
    const during = await t.f.store.getWorkspace(t.f.id);
    expect({ state: during?.state, reason: during?.reasonCode }).toEqual({
      state: "terminating",
      reason: "source_resolution_failed",
    });
    // The supervisor waits for this answer before it exits, so the cause is recorded first.
    expect(t.sent).toContain("shutdown");
    release();
    await reported;
    await t.server.scheduler.drain();
    const row = await t.f.store.getWorkspace(t.f.id);
    expect({ state: row?.state, reason: row?.reasonCode }).toEqual({
      state: "failed",
      reason: "source_resolution_failed",
    });
  } finally {
    await t.dispose();
  }
});
