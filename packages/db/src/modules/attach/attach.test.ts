import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createPGliteFixture } from "../../test-fixtures";

test("attach leases keep their identity and revoke once", async () => {
  const f = await createPGliteFixture("attach-leases");
  try {
    const at = new Date();
    const lease = {
      id: randomUUID(),
      workspaceId: randomUUID(),
      incarnationId: "generation-1",
      principalId: f.principal.id,
      keyId: randomUUID(),
      session: randomUUID(),
      root: "/srv/app",
      secretDigest: new Uint8Array([1, 2, 3]),
      createdAt: at,
      expiresAt: new Date(at.getTime() + 60_000),
      revokedAt: null,
    };
    expect(await f.store.attachLeases.create(lease)).toEqual(lease);
    expect(await f.store.attachLeases.get(lease.id)).toEqual(lease);
    const revoked = await f.store.attachLeases.revoke(lease.id, new Date(at.getTime() + 1000));
    expect(revoked?.revokedAt).toEqual(new Date(at.getTime() + 1000));
    // A second revoke keeps the first time.
    expect((await f.store.attachLeases.revoke(lease.id, new Date()))?.revokedAt).toEqual(revoked?.revokedAt);
    expect(await f.store.attachLeases.get(randomUUID())).toBeNull();
  } finally {
    await f.dispose();
  }
});

test("a session has one target, and attaching again returns the one it replaced", async () => {
  const f = await createPGliteFixture("session-targets");
  try {
    const at = new Date();
    const sessionId = randomUUID();
    const target = {
      bindingId: randomUUID(),
      principalId: f.principal.id,
      sessionId,
      controller: "dev",
      workspaceId: randomUUID(),
      incarnationId: "generation-1",
      root: "/srv/app",
      leaseId: randomUUID(),
      lease: "pal_first",
      expiresAt: new Date(at.getTime() + 60_000),
      attachedAt: at,
    };
    expect(await f.store.sessionTargets.put(target)).toBeNull();
    const replacement = {
      ...target,
      bindingId: randomUUID(),
      leaseId: randomUUID(),
      lease: "pal_second",
      incarnationId: "generation-2",
    };
    expect(await f.store.sessionTargets.put(replacement)).toEqual(target);
    expect(await f.store.sessionTargets.get(f.principal.id, sessionId)).toEqual(replacement);
    // A producer call reaches the target only while the session is open and on a workspace.
    expect(await f.store.sessionTargets.current(f.principal.id, sessionId)).toBeNull();
    const session = { principalId: f.principal.id, sessionId, conversationId: sessionId, session: {} as never };
    await f.context.db.insert(f.context.tables.managedSessions).values(session);
    expect(await f.store.sessionTargets.current(f.principal.id, sessionId)).toBeNull();
    const binding = { workspaceId: randomUUID(), incarnationId: "i", generation: 1 };
    await f.context.db.update(f.context.tables.managedSessions).set({ binding });
    expect(await f.store.sessionTargets.current(f.principal.id, sessionId)).toEqual({
      target: replacement,
      workspaceId: binding.workspaceId,
    });
    const close = { cancelId: randomUUID(), requestedAt: at.toISOString() } as never;
    await f.context.db.update(f.context.tables.managedSessions).set({ close });
    expect(await f.store.sessionTargets.current(f.principal.id, sessionId)).toBeNull();
    expect(await f.store.sessionTargets.remove(f.principal.id, sessionId)).toEqual(replacement);
    expect(await f.store.sessionTargets.get(f.principal.id, sessionId)).toBeNull();
    expect(await f.store.sessionTargets.remove(f.principal.id, sessionId)).toBeNull();
  } finally {
    await f.dispose();
  }
});
