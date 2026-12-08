import { expect, test } from "bun:test";
import { ConversationPageSchema, LogPageSchema, WorkspaceCreateRequestSchema } from "@pstdio/pocketcoder-contracts";
import { forwardWorkspaceRequest, isWorkspaceRequest, workspaceRequestLimit } from "./workspace-gateway";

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

test("the gateway allows clients to inspect an approved template by name", () => {
  expect(isWorkspaceRequest("GET", "/v1/templates/remote-tests")).toBe(true);
  expect(isWorkspaceRequest("POST", "/v1/templates/remote-tests")).toBe(false);
  expect(isWorkspaceRequest("GET", "/v1/templates/remote-tests/unexpected")).toBe(false);
});

test("the ordinary workspace routes upload an input and read a retained job report", async () => {
  const root = `/v1/workspaces/${workspace}`;
  const uploadPath = `${root}/attachments/${workspace}`;
  const exportPath = `${root}/exports/${workspace}/content`;
  expect(isWorkspaceRequest("PUT", uploadPath)).toBe(true);
  expect(isWorkspaceRequest("GET", `${root}/executions/${workspace}/exports`)).toBe(true);
  expect(isWorkspaceRequest("GET", exportPath)).toBe(true);
  expect(isWorkspaceRequest("PUT", exportPath)).toBe(false);
  const bytes = Uint8Array.of(0, 0xff, 0x80);
  const metadata = {
    "content-type": "application/octet-stream",
    "content-disposition": 'attachment; filename="source.bin"',
    "content-length": String(bytes.length),
    "x-content-sha256": new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
  };
  const uploaded = await forwardWorkspaceRequest(
    new Request(`https://gateway.example.com${uploadPath}`, { method: "PUT", headers: metadata, body: bytes }),
    key,
    async (url, init) => {
      expect(url).toBe(`${key.endpoint}${uploadPath}`);
      expect(init.method).toBe("PUT");
      expect(Object.fromEntries(new Headers(init.headers))).toMatchObject({
        ...metadata,
        authorization: `Bearer ${key.token}`,
      });
      expect(new Uint8Array(init.body as ArrayBuffer)).toEqual(bytes);
      return Response.json({ fileId: workspace }, { status: 201 });
    },
  );
  expect(uploaded.status).toBe(201);
  const exported = await forwardWorkspaceRequest(
    new Request(`https://gateway.example.com${exportPath}`),
    key,
    async (url, init) => {
      expect(url).toBe(`${key.endpoint}${exportPath}`);
      expect(init.signal?.aborted).toBe(false);
      return new Response(bytes, { headers: { "content-type": "application/octet-stream" } });
    },
  );
  expect(exported.status).toBe(200);
  expect(exported.headers.get("content-type")).toBe("application/octet-stream");
  expect(new Uint8Array(await exported.arrayBuffer())).toEqual(bytes);
});

test("the gateway stops reading an oversized workspace POST", async () => {
  let chunks = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        controller.enqueue(new Uint8Array(workspaceRequestLimit / 2));
        if (++chunks === 5) controller.close();
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  const request = new Request("https://gateway.example.com/v1/workspaces", { method: "POST", body });
  const response = await forwardWorkspaceRequest(request, key, async () => {
    throw new Error("An oversized request must stay in the gateway");
  });
  expect(response.status).toBe(413);
  expect(chunks).toBe(3);
  expect(cancelled).toBe(true);
});

test("the gateway requires the caller to declare an attachment's exact size", async () => {
  const url = `https://gateway.example.com/v1/workspaces/${workspace}/attachments/${workspace}`;
  for (const headers of [new Headers(), new Headers({ "content-length": "2" })]) {
    const response = await forwardWorkspaceRequest(new Request(url, { method: "PUT", headers, body: "abc" }), key, () =>
      Promise.reject(new Error("invalid upload reached the controller")),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "attachment.invalid" } });
  }
});

test("binary reports can exceed the gateway's JSON response limit", async () => {
  const chunks = [new Uint8Array(3 * 1024 * 1024).fill(0x66), new Uint8Array(3 * 1024 * 1024).fill(0xff)];
  const report = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  const response = await forwardWorkspaceRequest(
    new Request(`https://gateway.example.com/v1/workspaces/${workspace}/exports/${workspace}/content`),
    key,
    async () => new Response(report, { headers: { "content-type": "application/octet-stream" } }),
  );
  expect(response.status).toBe(200);
  expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.concat(chunks));
});

test("the gateway never relays credential bytes split across download chunks", async () => {
  const report = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("result pkt_"));
      controller.enqueue(new TextEncoder().encode("fixture"));
      controller.close();
    },
  });
  const response = await forwardWorkspaceRequest(
    new Request(`https://gateway.example.com/v1/workspaces/${workspace}/exports/${workspace}/content`),
    key,
    async () => new Response(report, { headers: { "content-type": "application/octet-stream" } }),
  );
  await expect(response.arrayBuffer()).rejects.toThrow("protected credential");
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
