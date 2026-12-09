import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { digestSecret } from "@pstdio/pocketcoder-auth";
import { createTestStoreFactory } from "@pstdio/pocketcoder-db/testing";
import { createMaintenance } from "../maintenance/maintenance";
import { authed, createTestServer, SERVER_TEST_PEPPER, type TestServer } from "../testing/test-server.test";
import { issueLease, otherTenant, readyWorkspace } from "./attach-fixture.test";

const createStore = createTestStoreFactory();

function client(server: TestServer) {
  const send = (token: string, path: string, method: string, body?: unknown) =>
    server.app.request(path, authed(token, { method, ...(body ? { body: JSON.stringify(body) } : {}) }));
  const holder = (lease: string, session: string, operation: unknown) =>
    server.app.request("/v1/attach", {
      method: "POST",
      headers: { authorization: `Bearer ${lease}`, "content-type": "application/json" },
      body: JSON.stringify({ session, operation }),
    });
  return { send, holder };
}

const codeOf = async (response: Response) => ((await response.json()) as { error: { code: string } }).error.code;

test("a lease reaches one workspace generation for one session and only its tenant issues it", async () => {
  const server = await createTestServer(await createStore());
  const owner = await server.store.getMachineKeyWithPrincipal(server.keyId);
  if (!owner) throw new Error("missing owner");
  const { send, holder } = client(server);
  const id = await readyWorkspace(server, owner.principal.id);
  const session = randomUUID();

  // Another tenant cannot see the workspace, and a key without the terminal permission cannot attach.
  expect(
    (await send(await otherTenant(server), `/v1/workspaces/${id}/attach-leases`, "POST", { session })).status,
  ).toBe(404);
  expect((await send(server.limitedToken, `/v1/workspaces/${id}/attach-leases`, "POST", { session })).status).toBe(403);
  const withoutSource = await readyWorkspace(server, owner.principal.id, false);
  const refused = await send(server.token, `/v1/workspaces/${withoutSource}/attach-leases`, "POST", { session });
  expect(await codeOf(refused)).toBe("operation.unsupported");

  const created = await send(server.token, `/v1/workspaces/${id}/attach-leases`, "POST", { session, ttlSeconds: 60 });
  expect(created.status).toBe(201);
  const lease = (await created.json()) as {
    id: string;
    token: string;
    root: string;
    state: string;
    incarnationId: string;
  };
  expect(lease).toMatchObject({ root: "/srv/app", state: "active", incarnationId: id });

  const described = await holder(lease.token, session, { op: "describe" });
  expect(await described.json()).toMatchObject({ leaseId: lease.id, workspaceId: id, root: "/srv/app" });
  // The lease is bound to its session, and every path must stay in the checkout.
  expect(await codeOf(await holder(lease.token, randomUUID(), { op: "describe" }))).toBe("auth.invalid_key");
  expect(await codeOf(await holder("pal_not-a-lease", session, { op: "describe" }))).toBe("auth.invalid_key");
  expect(await codeOf(await holder(lease.token, session, { op: "read", path: "/srv/app/../etc/passwd" }))).toBe(
    "validation.invalid",
  );
  // This provider has no attached tools; E2B has.
  expect(await codeOf(await holder(lease.token, session, { op: "read", path: "/srv/app/README.md" }))).toBe(
    "operation.unsupported",
  );

  // Revoking ends the lease at once.
  expect(
    await (await send(server.token, `/v1/workspaces/${id}/attach-leases/${lease.id}/revoke`, "POST", {})).json(),
  ).toMatchObject({
    state: "revoked",
  });
  expect(await codeOf(await holder(lease.token, session, { op: "describe" }))).toBe("target.lease_ended");

  // A stopped workspace ends a live lease; a replacement needs a new one.
  const second = (await (
    await send(server.token, `/v1/workspaces/${id}/attach-leases`, "POST", { session })
  ).json()) as {
    id: string;
    token: string;
  };
  await server.store.transition(id, { from: ["ready"], to: "terminating", at: new Date() });
  const gone = await holder(second.token, session, { op: "describe" });
  expect(gone.status).toBe(410);
  expect(await codeOf(gone)).toBe("target.gone");
  expect(
    await (await send(server.token, `/v1/workspaces/${id}/attach-leases/${second.id}`, "GET")).json(),
  ).toMatchObject({
    state: "ended",
  });
});

test("controller maintenance pauses valid attachment requests", async () => {
  const maintenance = createMaintenance();
  const server = await createTestServer(await createStore(), {}, undefined, { maintenance });
  const owner = await server.store.getMachineKeyWithPrincipal(server.keyId);
  if (!owner) throw new Error("missing owner");
  const { send, holder } = client(server);
  const id = await readyWorkspace(server, owner.principal.id);
  const session = randomUUID();
  const lease = (await (
    await send(server.token, `/v1/workspaces/${id}/attach-leases`, "POST", { session })
  ).json()) as { token: string };
  const describe = () => holder(lease.token, session, { op: "describe" });

  maintenance.fence();
  try {
    const response = await describe();
    expect(response.status).toBe(503);
    expect(await codeOf(response)).toBe("maintenance.active");
  } finally {
    maintenance.release();
  }
  expect((await describe()).status).toBe(200);
});

test("an expired lease ends, and the holder can release a lease itself", async () => {
  const server = await createTestServer(await createStore());
  const owner = await server.store.getMachineKeyWithPrincipal(server.keyId);
  if (!owner) throw new Error("missing owner");
  const { send, holder } = client(server);
  const id = await readyWorkspace(server, owner.principal.id);
  const session = randomUUID();
  const leaseId = randomUUID();
  const secret = "expired-secret";
  await server.store.attachLeases.create({
    id: leaseId,
    workspaceId: id,
    incarnationId: id,
    principalId: owner.principal.id,
    keyId: server.keyId,
    session,
    root: "/srv/app",
    secretDigest: digestSecret(SERVER_TEST_PEPPER, leaseId, secret),
    createdAt: new Date(Date.now() - 120_000),
    expiresAt: new Date(Date.now() - 60_000),
    revokedAt: null,
  });
  expect(await codeOf(await holder(`pal_${leaseId}_${secret}`, session, { op: "describe" }))).toBe(
    "target.lease_ended",
  );

  const lease = (await (
    await send(server.token, `/v1/workspaces/${id}/attach-leases`, "POST", { session })
  ).json()) as {
    id: string;
    token: string;
  };
  expect((await holder(lease.token, session, { op: "release" })).status).toBe(200);
  expect(await codeOf(await holder(lease.token, session, { op: "describe" }))).toBe("target.lease_ended");
});

test("a running attached command refreshes activity and an open lease alone leaves it unchanged", async () => {
  const server = await createTestServer(await createStore());
  const owner = await server.store.getMachineKeyWithPrincipal(server.keyId);
  if (!owner) throw new Error("missing owner");
  const id = await readyWorkspace(server, owner.principal.id, true, "40ms");
  await server.store.updateWorkspace(id, { providerKind: "e2b", providerRef: { kind: "e2b", id } }, new Date());
  const ready = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  Object.assign(server.driver, {
    workspaceTools: async () => ({
      async exec() {
        ready.resolve();
        await finish.promise;
        return { exitCode: 0, timedOut: false, stdout: "built", stderr: "" };
      },
    }),
  });
  const session = randomUUID();
  const { token } = await issueLease(server, id, session);
  const { holder } = client(server);
  const activity = async () => (await server.store.getWorkspace(id))?.lastActivityAt?.getTime() ?? 0;
  const running = holder(token, session, { op: "exec", command: "build", cwd: "/srv/app" });
  try {
    await ready.promise;
    const started = await activity();
    const limit = Date.now() + 500;
    while ((await activity()) <= started && Date.now() < limit) await Bun.sleep(10);
    expect(await activity()).toBeGreaterThan(started);
  } finally {
    finish.resolve();
    const response = await running;
    expect(await response.json()).toMatchObject({ exitCode: 0, stdout: "built" });
  }
  const completed = await activity();
  expect((await holder(token, session, { op: "describe" })).status).toBe(200);
  await Bun.sleep(60);
  expect(await activity()).toBe(completed);
  await server.scheduler.sweep();
  await server.scheduler.drain();
  expect(await server.store.getWorkspace(id)).toMatchObject({ state: "expired", reasonCode: "idle_expired" });
  expect(await codeOf(await holder(token, session, { op: "describe" }))).toBe("target.gone");
});
