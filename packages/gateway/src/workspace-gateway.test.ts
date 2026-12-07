import { expect, test } from "bun:test";
import { WorkspaceCreateRequestSchema } from "@pstdio/pocketcoder-contracts";
import { forwardWorkspaceRequest } from "./workspace-gateway";

const workspace = "1557ee8f-2190-4b6f-9277-b3461c521966";
const key = {
  endpoint: "https://controller.example.com",
  token: "pkt_fixture",
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
};

test("a launch request can carry the full default input budget", async () => {
  const launch = WorkspaceCreateRequestSchema.parse({
    external_id: "input-budget",
    template: { name: "example" },
    launch_input: { blob: "a".repeat(65_525) },
  });
  expect(Buffer.byteLength(JSON.stringify(launch.launch_input))).toBe(65_536);
  const result = await forwardWorkspaceRequest(
    new Request("https://gateway.example.com/v1/workspaces", {
      method: "POST",
      body: JSON.stringify(launch),
    }),
    key,
    async (_url, init) => {
      expect(JSON.parse(Buffer.from(init.body as ArrayBuffer).toString())).toEqual(launch);
      return Response.json({ id: workspace }, { status: 201 });
    },
  );
  expect(result.status).toBe(201);
});

test("a workspace change poll can outlive an ordinary controller request", async () => {
  const started = Date.now();
  const result = await forwardWorkspaceRequest(
    new Request(`https://gateway.example.com/v1/workspaces/${workspace}/changes?after=0&wait=30`),
    key,
    async (url, init) => {
      expect(new URL(url).searchParams.get("wait")).toBe("30");
      await Bun.sleep(8250);
      init.signal?.throwIfAborted();
      return Response.json({ state: "ready" });
    },
  );
  expect(result.status).toBe(200);
  expect(Date.now() - started).toBeGreaterThan(8000);
}, 10_000);
