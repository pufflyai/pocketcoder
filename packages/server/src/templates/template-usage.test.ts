import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createTestStoreFactory } from "@pstdio/pocketcoder-db/testing";
import { fixtureTemplateEcho } from "@pstdio/pocketcoder-testkit";
import { authed, createTestServer } from "../testing/test-server.test";

const createStore = createTestStoreFactory();

test("template usage is scoped to the exact version and calling principal", async () => {
  const store = await createStore();
  const server = await createTestServer(store);
  const request = (path: string, init?: RequestInit) => server.app.request(path, authed(server.token, init));
  const caller = await store.getMachineKeyWithPrincipal(server.keyId);
  if (!caller) throw new Error("Missing test principal");
  const source = fixtureTemplateEcho().manifest;
  await store.updatePrincipal(
    caller.principal.id,
    ["templates:read", "templates:write", "workspaces:create", "workspaces:read"],
    [source.metadata.name],
  );
  await store.publishTemplate(server.keyId, { ...source, spec: { ...source.spec, version: "2.0.0" } });
  async function create(version: string) {
    const response = await request("/v1/workspaces", {
      method: "POST",
      headers: { "idempotency-key": randomUUID() },
      body: JSON.stringify({ external_id: randomUUID(), template: { name: source.metadata.name, version } }),
    });
    expect(response.status).toBe(201);
    return ((await response.json()) as { id: string }).id;
  }
  const first = await create("1.0.0");
  const second = await create("2.0.0");
  const endpoint = "/v1/templates/fixture-echo/1.0.0/usage?kind=workload";
  const response = await request(endpoint);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ items: [{ id: first, kind: "workload" }], next_cursor: null });
  expect(first).not.toBe(second);

  const denied = await server.app.request(endpoint, authed(server.limitedToken));
  expect(denied.status).toBe(403);
});
