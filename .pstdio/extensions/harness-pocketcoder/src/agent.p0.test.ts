import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessContext, HarnessEventSink } from "@pstdio/sdk/extensions";
import { createMemoryStorage, makeCommandContext } from "@pstdio/sdk/testing";
import { createMachineHarness } from "./agent";
import { createInstances } from "./instance-client";

test("the standalone harness opens a machine owned by the PocketCoder Lab", async () => {
  const root = await mkdtemp(join(tmpdir(), "pocketcoder-harness-"));
  const instanceId = randomUUID();
  const machineId = randomUUID();
  const instances = createInstances(root);
  const paths: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      paths.push(path);
      if (path.endsWith("/requests/capabilities")) return Response.json({ requests: true, attachments: true });
      if (path.endsWith("/conversation/open")) return Response.json({ turns: [] });
      if (path.includes("/conversations/")) return Response.json({ items: [], next_cursor: null });
      return Response.json({ id: machineId, state: "ready" });
    },
  });
  try {
    await mkdir(join(root, instanceId));
    await Bun.write(join(root, instanceId, "instance.json"), JSON.stringify({ url: server.url.toString() }));
    await Bun.write(
      join(root, instanceId, "owner.json"),
      JSON.stringify({
        token: "fixture",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    );
    const storage = createMemoryStorage();
    const ctx: HarnessContext = {
      ...makeCommandContext({
        params: {},
        storage: createMemoryStorage(),
        projectId: "test",
        overrides: { extensionId: "pocketcoder.harness-pocketcoder" },
      }),
      logger: console,
      targetFiles: {
        async readText() {
          throw new Error("Machine turns should read through the controller");
        },
      },
      state: {
        get: (key) => storage.get(key),
        set: (key, value) => storage.set(key, value),
        delete: (key) => storage.delete(key),
      },
    };
    const harness = createMachineHarness(() => instances);
    const events: HarnessEventSink = { push() {}, getMessages: () => [] };
    const workspace = {
      workspaceId: randomUUID(),
      executionTarget: {
        kind: "remote" as const,
        providerId: "pocketcoder.pocketcoder.workspace-type.machine",
        providerRef: { version: 1, data: { instanceId, machineId } },
      },
    };
    const session = await harness.start(ctx, { sessionId: randomUUID(), workspace, prompt: "", events });
    expect(await session.done).toEqual({ status: "completed" });
    expect(session.agentSessionId).toStartWith(`${instanceId}:${machineId}:`);
    expect(paths).toContain(`/v1/workspaces/${machineId}/requests/capabilities`);
    expect(await harness.getMessages(ctx, { agentSessionId: session.agentSessionId ?? "" })).toEqual([]);
  } finally {
    await server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});
