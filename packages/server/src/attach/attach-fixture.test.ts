import { randomUUID } from "node:crypto";
import { issueMachineKey } from "@pstdio/pocketcoder-auth";
import { digestOf, snapshotOf } from "@pstdio/pocketcoder-contracts";
import { fixtureTemplateEcho } from "@pstdio/pocketcoder-testkit";
import { authed, SERVER_TEST_PEPPER, type TestServer } from "../testing/test-server.test";

// A ready workspace whose source was checked out into /srv/app, as on an E2B dev machine.
export async function readyWorkspace(server: TestServer, principalId: string, source = true, idle = "20m") {
  const template = await server.store.getTemplate("fixture-echo");
  if (!template) throw new Error("missing fixture template");
  const snapshot = snapshotOf(fixtureTemplateEcho());
  snapshot.spec.timeouts.idle = idle;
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

export async function otherTenant(server: TestServer) {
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

// Issues a lease on the target controller for one agent session.
export async function issueLease(server: TestServer, workspaceId: string, session: string) {
  const response = await server.app.request(
    `/v1/workspaces/${workspaceId}/attach-leases`,
    authed(server.token, { method: "POST", body: JSON.stringify({ session }) }),
  );
  return (await response.json()) as { id: string; token: string };
}
