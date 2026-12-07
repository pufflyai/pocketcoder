import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createTestStoreFactory } from "@pstdio/pocketcoder-db/testing";
import { fakeProducer, managedFixture } from "../sessions/managed-fixture.test";
import { authed, createTestServer } from "../testing/test-server.test";
import { issueLease, readyWorkspace } from "./attach-fixture.test";
import { type SessionTargets, sessionTargets } from "./session-targets";

const createStore = createTestStoreFactory();

test("an attached session's turns reach the target through this controller, which alone holds the lease", async () => {
  // The target controller with a ready dev workspace, reachable over HTTP.
  const target = await createTestServer(await createStore());
  const owner = await target.store.getMachineKeyWithPrincipal(target.keyId);
  if (!owner) throw new Error("missing owner");
  const workspaceId = await readyWorkspace(target, owner.principal.id);
  const http = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: target.app.fetch });
  const producer = fakeProducer();
  let targets: SessionTargets | undefined;
  const m = await managedFixture(producer.server.port, {
    targets: (store) => {
      targets ??= sessionTargets({
        store,
        controllers: { dev: `http://127.0.0.1:${http.port}` },
        signingKey: "test-signing-key",
        agentUrl: "http://agent.test",
      });
      return targets;
    },
  });
  try {
    if (!targets) throw new Error("missing targets");
    const principalId = m.f.principal.id;
    const sessionId = await m.session();
    const attach = (lease: string, workspace = workspaceId, controller = "dev") =>
      (targets as SessionTargets).attach(principalId, sessionId, { controller, workspaceId: workspace, lease });

    // The target refuses a lease issued for another session, and this controller one for another workspace.
    const foreign = await issueLease(target, workspaceId, randomUUID());
    await expect(attach(foreign.token)).rejects.toMatchObject({ code: "auth.invalid_key" });
    const first = await issueLease(target, workspaceId, sessionId);
    await expect(attach(first.token, randomUUID())).rejects.toMatchObject({ code: "validation.invalid" });
    await expect(attach(first.token, workspaceId, "unknown")).rejects.toMatchObject({ code: "validation.invalid" });

    expect((await attach(first.token)).target).toMatchObject({ controller: "dev", workspaceId, root: "/srv/app" });
    // Attaching again replaces the target and revokes the lease it replaced.
    const lease = await issueLease(target, workspaceId, sessionId);
    const attached = await attach(lease.token);
    expect(attached.target).toMatchObject({ leaseId: lease.id, incarnationId: workspaceId });
    expect(JSON.stringify(attached)).not.toContain(lease.token);
    const leaseState = async (id: string) => {
      const response = await target.app.request(
        `/v1/workspaces/${workspaceId}/attach-leases/${id}`,
        authed(target.token, { method: "GET" }),
      );
      return ((await response.json()) as { state: string }).state;
    };
    expect(await leaseState(first.id)).toBe("revoked");

    // A request carries a grant for this turn, never the lease.
    await m.submit(sessionId, "run attached");
    await m.settle();
    const [sent] = producer.sent("run attached");
    const grant = sent?.target;
    if (!grant) throw new Error("The request carried no target grant");
    expect(grant).toMatchObject({ url: `http://agent.test/v1/agent/targets/${sessionId}`, root: "/srv/app" });
    expect(JSON.stringify(sent)).not.toContain(lease.token);
    const claims = JSON.parse(Buffer.from(grant.token.split(".")[0]!, "base64url").toString("utf8"));
    const original = await m.f.store.sessionTargets.get(principalId, sessionId);
    if (!original) throw new Error("The session has no attachment");
    expect(claims).toMatchObject({ leaseId: lease.id, bindingId: original.bindingId });

    // The grant reaches the target with the lease. This fixture provider has no attached tools,
    // so the target's own answer comes back.
    const read = { op: "read", path: "/srv/app/README.md" } as const;
    await expect(targets.forward(grant.token, sessionId, read)).rejects.toMatchObject({
      code: "operation.unsupported",
    });
    await expect(targets.forward(grant.token, sessionId, { op: "read", path: "/etc/passwd" })).rejects.toMatchObject({
      code: "validation.invalid",
    });
    await expect(targets.forward(`${grant.token}x`, sessionId, read)).rejects.toMatchObject({
      code: "auth.invalid_key",
    });
    await expect(targets.forward(grant.token, randomUUID(), read)).rejects.toMatchObject({ code: "auth.invalid_key" });

    // Detaching revokes the lease, and the turn's grant finds no target.
    expect(await targets.detach(principalId, sessionId)).toEqual({ target: null });
    expect(await leaseState(lease.id)).toBe("revoked");
    await expect(targets.forward(grant.token, sessionId, read)).rejects.toMatchObject({ code: "target.detached" });

    // A grant for compute the session is not on, such as its previous workspace, does not work.
    await attach((await issueLease(target, workspaceId, sessionId)).token);
    await expect(targets.forward(grant.token, sessionId, { op: "describe" })).rejects.toMatchObject({
      code: "auth.invalid_key",
    });
    const record = {
      acceptance: { callerPrincipalId: principalId },
      conversationIdentity: { conversation_id: sessionId },
    };
    const elsewhere = await targets.grant(record as never, { id: randomUUID() } as never);
    if (!elsewhere) throw new Error("missing grant");
    await expect(targets.forward(elsewhere.token, sessionId, read)).rejects.toMatchObject({ code: "auth.invalid_key" });
  } finally {
    http.stop(true);
    producer.server.stop(true);
  }
});
