import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { digestSecret, issueMachineKey } from "@pstdio/pocketcoder-auth";
import { digestOf, snapshotOf } from "@pstdio/pocketcoder-contracts";
import { createTestStoreFactory } from "@pstdio/pocketcoder-db/testing";
import { fixtureTemplateEcho } from "@pstdio/pocketcoder-testkit";
import { authed, createTestServer, SERVER_TEST_PEPPER, type TestServer } from "../testing/test-server.test";

const createStore = createTestStoreFactory();

// A ready workspace whose source was checked out into /srv/app, as on an E2B dev machine.
async function readyWorkspace(server: TestServer, principalId: string, source = true) {
  const template = await server.store.getTemplate("fixture-echo");
  if (!template) throw new Error("missing fixture template");
  const snapshot = snapshotOf(fixtureTemplateEcho());
  snapshot.spec.persistence = {
    ...snapshot.spec.persistence,
    mounts: [{ name: "worktree", target: "/srv/app", maxBytes: 1024, maxFiles: 10 }],
  };
  snapshot.spec.source = {
    kind: "git",
    destinationMount: "worktree",
    allowedRevision: "branch-tag-or-commit",
    repositories: { app: { url: "https://git.example.test/app.git" } },
  };
  const id = randomUUID();
  await server.store.insertWorkspace({
    id,
    principalId,
    externalId: id,
    idempotencyKey: id,
    requestDigest: digestOf(id),
    templateId: template.id,
    templateSnapshot: snapshot,
    launchInput: null,
    metadata: {},
    sourceDescriptor: source ? { kind: "git", repository: "app", revision: "main" } : null,
    deadlineAt: new Date(Date.now() + 600_000),
    createdAt: new Date(),
  });
  for (const [from, to] of [
    ["queued", "provisioning"],
    ["provisioning", "connected"],
    ["connected", "ready"],
  ] as const)
    await server.store.transition(id, { from: [from], to, at: new Date() });
  return id;
}

async function otherTenant(server: TestServer) {
  const principal = await server.store.createPrincipal("other-tenant", ["terminal:attach"], ["*"]);
  const key = issueMachineKey(SERVER_TEST_PEPPER);
  await server.store.insertMachineKey({
    id: key.id,
    principalId: principal.id,
    secretDigest: key.secretDigest,
    scopes: [],
    createdAt: new Date(),
    expiresAt: null,
    revokedAt: null,
    lastUsedAt: null,
  });
  return key.token;
}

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
