import { expect, test } from "bun:test";
import { ConversationPageSchema, LogPageSchema, WorkspaceCreateRequestSchema } from "@pstdio/pocketcoder-contracts";
import { forwardWorkspaceRequest, isWorkspaceRequest } from "./workspace-gateway";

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

test("log pages keep the controller cursor when large chunks require a smaller page", async () => {
  const result = await forwardWorkspaceRequest(
    new Request(`https://gateway.example.com/v1/workspaces/${workspace}/logs?limit=200&cursor=previous`),
    key,
    async (url) => {
      const { searchParams } = new URL(url);
      expect(searchParams.get("cursor")).toBe("previous");
      const retainedLogs = Array.from({ length: 81 }, (_, index) => ({
        seq: index + 1,
        stream: "stdout",
        occurred_at: new Date().toISOString(),
        content: "\u0001".repeat(65_536),
      }));
      const limit = Number(searchParams.get("limit"));
      return Response.json({ items: retainedLogs.slice(0, limit), next_cursor: "continue-from-last-log" });
    },
  );
  expect(result.status).toBe(200);
  const page = LogPageSchema.parse(await result.json());
  expect(page.items).toHaveLength(12);
  expect(page.next_cursor).toBe("continue-from-last-log");
});

test("workspace conversations allow reading the list and an individual conversation", () => {
  const conversations = `/v1/workspaces/${workspace}/conversations`;
  expect(isWorkspaceRequest("GET", conversations)).toBe(true);
  expect(isWorkspaceRequest("GET", `${conversations}/${workspace}`)).toBe(true);
  expect(isWorkspaceRequest("DELETE", `${conversations}/${workspace}`)).toBe(false);
});

test("large conversation history keeps its cursor while fitting the gateway response budget", async () => {
  const result = await forwardWorkspaceRequest(
    new Request(`https://gateway.example.com/v1/workspaces/${workspace}/conversation?cursor=previous`),
    key,
    async (url) => {
      const { searchParams } = new URL(url);
      expect(searchParams.get("cursor")).toBe("previous");
      const items = Array.from({ length: 20 }, (_, index) => ({
        seq: index + 1,
        message_id: String(index),
        role: "assistant",
        occurred_at: new Date().toISOString(),
        content: "\u0001".repeat(262_144),
      }));
      return Response.json({
        items: items.slice(0, Number(searchParams.get("limit") ?? 100)),
        retention: { status: "retained", expires_at: null },
        next_cursor: "continue-from-last-message",
      });
    },
  );
  expect(result.status).toBe(200);
  const page = ConversationPageSchema.parse(await result.json());
  expect(page.items).toHaveLength(3);
  expect(page.next_cursor).toBe("continue-from-last-message");
});
