import { expect, test } from "bun:test";
import { issueMachineKey } from "@pstdio/pocketcoder-auth";
import { type Scope, WorkspaceActivitySchema, type WorkspaceState } from "@pstdio/pocketcoder-contracts";
import { createTestStoreFactory } from "@pstdio/pocketcoder-db/testing";
import { authed, createTestServer, SERVER_TEST_PEPPER, type TestServer } from "../testing/test-server.test";

const createStore = createTestStoreFactory();
const path = "/v1/workspaces/activity";

async function createKey(fixture: TestServer, name: string, grants: Scope[], scopes = grants) {
  const principal = await fixture.store.createPrincipal(name, grants, ["*"]);
  const key = issueMachineKey(SERVER_TEST_PEPPER);
  await fixture.store.insertMachineKey({
    id: key.id,
    principalId: principal.id,
    secretDigest: key.secretDigest,
    scopes,
    createdAt: new Date(),
    expiresAt: null,
    revokedAt: null,
    lastUsedAt: null,
  });
  return key.token;
}

async function start(fixture: TestServer, token: string, template: string, id: string, at: Date, ready = true) {
  const response = await fixture.app.request(
    "/v1/workspaces",
    authed(token, {
      method: "POST",
      headers: { "idempotency-key": id },
      body: JSON.stringify({ external_id: id, template: { name: template } }),
    }),
  );
  expect(response.status).toBe(201);
  const workspace = (await response.json()) as { id: string };
  await change(fixture, workspace.id, "queued", "provisioning", at);
  if (ready) {
    await change(fixture, workspace.id, "provisioning", "connected", at);
    await change(fixture, workspace.id, "connected", "ready", at);
  }
  return workspace.id;
}

async function change(fixture: TestServer, id: string, from: WorkspaceState, to: WorkspaceState, at: Date) {
  const patch = to === "ready" ? { readyAt: at } : undefined;
  expect(await fixture.store.transition(id, { from: [from], to, at, patch })).toMatchObject({ state: to });
}

test("workspace activity includes only the signed-in owner unless the effective key has admin access", async () => {
  const fixture = await createTestServer(await createStore(), { globalActiveWorkspaces: 0 });
  const other = await createKey(fixture, "other", ["workspaces:create", "workspaces:read"]);
  const owner = await createKey(fixture, "admin-owner", ["admin"]);
  const ownerReadKey = await createKey(fixture, "admin-with-read-key", ["admin"], ["workspaces:read"]);
  const adminReader = await createKey(fixture, "activity-admin", ["workspaces:read", "workspaces:activity:all"]);
  const since = (minutes: number) => new Date(Date.now() - minutes * 60_000);

  await start(fixture, fixture.token, "fixture-echo", "own", since(80));
  const short = await start(fixture, fixture.token, "fixture-echo", "short", since(15));
  await change(fixture, short, "ready", "failed", since(10));
  const failed = await start(fixture, fixture.token, "fixture-echo", "never-ready", since(13), false);
  await change(fixture, failed, "provisioning", "failed", since(8));
  await start(fixture, other, "fixture-terminal", "other", since(5));

  async function activity(token: string) {
    const response = await fixture.app.request(`${path}?range=hour`, authed(token));
    expect(response.status).toBe(200);
    return WorkspaceActivitySchema.parse(await response.json());
  }

  const own = await activity(fixture.token);
  expect(own).toMatchObject({ running: 1, peak: 2, byTemplate: [{ template: "fixture-echo" }] });
  expect(own.points.map(({ count }) => count)).toEqual([1, 2, 1, 1]);
  expect(await activity(other)).toMatchObject({
    running: 1,
    peak: 1,
    byTemplate: [{ template: "fixture-terminal" }],
  });
  for (const token of [owner, adminReader]) {
    expect(await activity(token)).toMatchObject({
      running: 2,
      peak: 2,
      byTemplate: [{ template: "fixture-echo" }, { template: "fixture-terminal" }],
    });
  }
  expect(await activity(ownerReadKey)).toMatchObject({ running: 0, peak: 0, byTemplate: [] });

  expect((await fixture.app.request(path)).status).toBe(401);
  expect((await fixture.app.request(path, authed(fixture.limitedToken))).status).toBe(403);
  expect((await fixture.app.request(`${path}?range=month`, authed(other))).status).toBe(400);
});
