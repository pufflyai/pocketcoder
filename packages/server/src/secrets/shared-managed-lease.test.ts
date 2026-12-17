import { expect, test } from "bun:test";
import { Hub } from "../control-channel/hub";
import { sessionCredentials } from "../control-channel/session-credentials";
import { createSessionRecovery } from "../sessions/recovery";
import { leaseServiceFixture } from "./lease-service-fixture";
import { credentialedProfile } from "./managed-lease-fixture";

test("credentialed sessions sharing one workspace each hold and lose only their own leases", async () => {
  const f = await leaseServiceFixture("memory", undefined, undefined, true);
  try {
    const profile = await credentialedProfile(f, { credentialPlacement: "shared" });
    const binding = { workspaceId: f.workspace.id, incarnationId: profile.incarnationId, generation: 1 };
    const closing = await profile.session();
    const sibling = await profile.session();
    const third = await profile.session();
    for (const identity of [closing, sibling, third]) await f.store.managed.sessions.bind(identity, 0, binding);
    const issue = (identity: typeof closing) => f.service.issueManaged(identity, f.workspace.id, 1, "runtime");
    const [first, second, last] = await Promise.all([issue(closing), issue(sibling), issue(third)]);
    expect(first.lease.managedAuthority?.sessionId).toBe(closing.sessionId);
    expect(second.lease.managedAuthority?.sessionId).toBe(sibling.sessionId);
    for (const issued of [first, second, last])
      expect(await f.issuer.resource(issued.credential, issued.lease.managedAuthority!.sessionId)).toBe(200);

    const current = await f.store.managed.sessions.get(f.key.id, closing.sessionId);
    await f.store.managed.sessions.appendObservation(closing, current.revision, "closed", null);
    await expect(f.service.renew(f.workspace.id, first.lease.id)).rejects.toThrow();
    const renewed = await f.service.renew(f.workspace.id, second.lease.id);
    await f.service.completeRenewal(f.workspace.id, second.lease.id, renewed.lease.id);

    await f.service.revokeSession(f.workspace.id, closing.sessionId);
    await f.service.removed(f.workspace.id, closing.sessionId);
    expect((await f.store.getWorkspaceLease(first.lease.id))?.state).toBe("revoked");
    expect(await f.issuer.resource(renewed.credential, sibling.sessionId)).toBe(200);
    expect(await f.issuer.resource(last.credential, third.sessionId)).toBe(200);
  } finally {
    await f.close();
  }
});

test("only sessions of the same opted-in profile join a credentialed workspace", async () => {
  const f = await leaseServiceFixture("memory", undefined, undefined, true);
  try {
    const shared = await credentialedProfile(f, { credentialPlacement: "shared" });
    const binding = { workspaceId: f.workspace.id, incarnationId: shared.incarnationId, generation: 1 };
    await f.store.managed.sessions.bind(await shared.session(), 0, binding);
    const other = await shared.profile();
    await expect(f.store.managed.sessions.bind(await other.session(), 0, binding)).rejects.toThrow(
      "Session profile is unavailable",
    );
  } finally {
    await f.close();
  }
});

test("a session of a workload template receives a lease for its credential slot", async () => {
  const f = await leaseServiceFixture("memory", undefined, undefined, true);
  try {
    const profile = await credentialedProfile(f, { credentialPlacement: "shared", workload: true });
    const identity = await profile.session();
    await f.store.managed.sessions.bind(identity, 0, {
      workspaceId: f.workspace.id,
      incarnationId: profile.incarnationId,
      generation: 1,
    });
    const issued = await f.service.issueManaged(identity, f.workspace.id, 1, "runtime");
    expect(issued.lease.managedAuthority).toMatchObject({ sessionId: identity.sessionId, slot: "runtime" });
    expect(await f.issuer.resource(issued.credential, issued.lease.managedAuthority!.sessionId)).toBe(200);
  } finally {
    await f.close();
  }
});

test("a yielding chat cannot renew or release its slot before the workspace removes its lease", async () => {
  const f = await leaseServiceFixture("memory", undefined, undefined, true);
  try {
    const profile = await credentialedProfile(f, { credentialPlacement: "shared" });
    const id = await profile.session();
    const slot = { ...id, workspaceId: f.workspace.id, generation: 1 };
    const { sessions, capacity } = f.store.managed;
    await sessions.bind(id, 0, { workspaceId: slot.workspaceId, incarnationId: profile.incarnationId, generation: 1 });
    const issued = await f.service.issueManaged(id, slot.workspaceId, 1, "runtime");
    const current = await sessions.get(f.key.id, id.sessionId);
    await sessions.appendObservation(id, current.revision, "suspended", "yielding_slot");
    await expect(f.service.renew(slot.workspaceId, issued.lease.id)).rejects.toThrow();
    await f.service.revokeSession(slot.workspaceId, id.sessionId);
    await capacity.processStopped(slot, profile.incarnationId, new Date());
    expect(await sessions.binding(f.key.id, id.sessionId)).toMatchObject({ generation: 1 });
    await f.service.removed(slot.workspaceId, id.sessionId);
    await capacity.processStopped(slot, profile.incarnationId, new Date());
    expect(await sessions.binding(f.key.id, id.sessionId)).toBeNull();

    await sessions.bind(id, 2, { workspaceId: slot.workspaceId, incarnationId: profile.incarnationId, generation: 2 });
    const next = await f.service.issueManaged(id, slot.workspaceId, 2, "runtime");
    await f.service.removed(slot.workspaceId, id.sessionId);
    expect(await f.store.getWorkspaceLease(next.lease.id)).toMatchObject({ state: "delivered", removedAt: null });
  } finally {
    await f.close();
  }
});

test("an issuer outage holds a yielding slot until the last credential expires and still retries revocation", async () => {
  const f = await leaseServiceFixture("memory", undefined, undefined, true);
  try {
    const profile = await credentialedProfile(f, { credentialPlacement: "shared" });
    profile.config.revoke = true;
    await profile.profile();
    const id = await profile.session();
    const { sessions } = f.store.managed;
    const binding = { workspaceId: f.workspace.id, incarnationId: profile.incarnationId, generation: 1 };
    await sessions.bind(id, 0, binding);
    f.issuer.controls.leaseLifetimeMs = 5_000;
    const first = await f.service.issueManaged(id, f.workspace.id, 1, "runtime");
    f.issuer.controls.leaseLifetimeMs = 10_000;
    const last = await f.service.renew(f.workspace.id, first.lease.id);
    await f.service.completeRenewal(f.workspace.id, first.lease.id, last.lease.id);
    const current = await sessions.get(f.key.id, id.sessionId);
    await sessions.appendObservation(id, current.revision, "suspended", "yielding_slot");
    const unexpected = async () => {
      throw new Error("Handoff must not launch or stop a workspace");
    };
    const recovery = createSessionRecovery({
      store: f.store,
      launcher: { create: unexpected, stop: unexpected },
      credentials: sessionCredentials({ store: f.store, hub: new Hub(), workspaceLeases: f.service }),
      now: f.now,
    });

    f.issuer.controls.reply = "outage";
    f.advanceToExpiry(first.lease.issuerExpiresAt);
    await recovery.tick();
    expect(await sessions.binding(f.key.id, id.sessionId)).toMatchObject({ generation: 1 });
    f.advanceToExpiry(last.lease.issuerExpiresAt);
    await recovery.tick();
    expect(await sessions.binding(f.key.id, id.sessionId)).toBeNull();
    expect((await f.store.getWorkspaceLease(last.lease.id))?.state).toBe("revoking");

    f.issuer.controls.reply = "valid";
    await sessions.bind(id, 2, { ...binding, generation: 2 });
    const next = await f.service.issueManaged(id, f.workspace.id, 2, "runtime");
    await f.service.revoke(last.lease.id);
    expect(f.issuer.controls.revokeCalls).toBe(1);
    expect((await f.store.getWorkspaceLease(last.lease.id))?.state).toBe("expired");
    expect(await f.issuer.resource(next.credential, id.sessionId)).toBe(200);
  } finally {
    await f.close();
  }
});
