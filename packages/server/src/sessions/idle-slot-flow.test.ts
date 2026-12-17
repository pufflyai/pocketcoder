import { expect, test } from "bun:test";
import { sharedPlacement } from "./shared-placement-fixture.test";

test("a sixth chat borrows one idle slot and the displaced chat resumes with its history", async () => {
  await sharedPlacement(async (p) => {
    await p.configure({ limits: { workspacesPerOwner: 1, sessionsPerWorkspace: 5 } });
    const first = await p.placedSession();
    await p.ticks(3);
    const chats = [first];
    for (let i = 1; i < 5; i++) chats.push(await p.placedSession());
    await p.ticks(3);
    await p.m.settle();
    expect(p.producer.sent("complete")).toHaveLength(5);

    expect(await p.slots()).toHaveLength(5);
    await p.m.submit(first, "complete recently");
    await p.m.settle();
    const sixth = await p.placedSession("complete sixth");
    await p.ticks(5);
    await p.m.settle();
    expect(p.producer.sent("complete sixth")).toHaveLength(1);
    const suspended = (await Promise.all(chats.map(p.session))).filter((s) => s.state === "suspended");
    expect(suspended).toHaveLength(1);
    const displaced = suspended[0]?.sessionId;
    if (!displaced) throw new Error("Missing displaced session");
    expect(displaced).not.toBe(first);
    expect(await p.slots()).toHaveLength(5);
    expect(await p.slots()).toContain(sixth);
    expect(p.credentials.filter((action) => action.startsWith("revoke:"))).toEqual([`revoke:${displaced}`]);

    await p.m.submit(displaced, "complete again");
    await p.ticks(5);
    await p.m.settle();
    expect(await p.slots()).toHaveLength(5);
    expect(await p.slots()).toContain(displaced);
    const revokes = p.credentials.filter((action) => action.startsWith("revoke:"));
    expect(new Set(revokes).size).toBe(2);
    expect(revokes).toHaveLength(2);
    expect(p.producer.sent("complete again")).toHaveLength(1);
    expect(p.producer.sent("complete again")[0]?.priorMessages).toEqual([
      { role: "user", content: "complete" },
      { role: "assistant", content: "done:complete" },
    ]);
    expect(p.launched).toHaveLength(1);
    expect(p.stopped).toEqual([]);
  });
});

test("a full workspace waits for cancel, then reuses only the canceled chat's slot", async () => {
  await sharedPlacement(async (p) => {
    await p.configure({ limits: { workspacesPerOwner: 1, sessionsPerWorkspace: 2 } });
    const running = await p.placedSession("keep running");
    await p.ticks(3);
    const canceling = await p.placedSession("cancel me");
    await p.ticks(3);
    await p.m.settle();
    const waiting = await p.placedSession("waiting");
    await p.ticks(3);
    await p.m.settle();
    expect(p.producer.sent("waiting")).toHaveLength(0);
    expect(p.credentials.filter((action) => action.startsWith("revoke:"))).toEqual([]);

    await p.m.f.store.managed.sessions.cancel(p.m.keyId, canceling, new Date());
    await p.m.settle();
    await p.ticks(5);
    await p.m.settle();
    expect(p.producer.sent("waiting")).toHaveLength(1);
    expect(await p.state(waiting)).toBe("ready");
    expect(await p.state(canceling)).toBe("suspended");
    expect(await p.state(running)).toBe("ready");
    expect(p.producer.sent("keep running")).toHaveLength(1);

    await p.m.submit(canceling, "complete after cancel");
    await p.ticks(3);
    await p.m.settle();
    expect(p.producer.sent("complete after cancel")).toHaveLength(0);
    await p.m.f.store.managed.sessions.cancel(p.m.keyId, canceling, new Date());
    await p.m.settle();
    await p.m.f.store.managed.sessions.cancel(p.m.keyId, waiting, new Date());
    await p.m.settle();
    await p.ticks(3);
    await p.m.settle();
    expect(p.producer.sent("complete after cancel")).toHaveLength(0);
    await p.m.submit(canceling, "complete next");
    await p.m.settle();
    await p.ticks(5);
    await p.m.settle();
    expect(p.producer.sent("complete next")).toHaveLength(1);
    expect(p.stopped).toEqual([]);
  });
});

test("a message during slot handoff waits for a new binding", async () => {
  await sharedPlacement(async (p) => {
    await p.configure({ limits: { workspacesPerOwner: 1, sessionsPerWorkspace: 1 } });
    const first = await p.placedSession();
    await p.ticks(3);
    await p.m.settle();
    const id = { principalId: p.m.f.principal.id, sessionId: first };
    const { sessions } = p.m.f.store.managed;
    await sessions.appendObservation(id, (await p.session(first)).revision, "suspended", "yielding_slot");

    await p.m.submit(first, "complete after handoff");
    await p.m.settle();
    expect(p.producer.sent("complete after handoff")).toHaveLength(0);
    await p.ticks(5);
    await p.m.settle();
    expect(p.producer.sent("complete after handoff")).toHaveLength(1);
    expect(await sessions.binding(p.m.keyId, first)).toMatchObject({ generation: 2 });
  });
});

test("a producer that may retain idle processes must drain before the slot can be reused", async () => {
  await sharedPlacement(async (p) => {
    await p.configure({ limits: { workspacesPerOwner: 1, sessionsPerWorkspace: 1 } });
    await p.placedSession();
    await p.ticks(3);
    await p.m.settle();
    await p.placedSession("waiting");
    await p.ticks(4);
    await p.m.settle();
    expect(p.producer.sent("waiting")).toHaveLength(0);
    expect(new Set(p.stopped)).toEqual(new Set(p.launched.map((w) => w.id)));
  }, false);
});

test("closing the yielding chat leaves the next slot available and its sibling running", async () => {
  await sharedPlacement(async (p) => {
    await p.configure({ limits: { workspacesPerOwner: 1, sessionsPerWorkspace: 2 } });
    const first = await p.placedSession();
    await p.ticks(3);
    const sibling = await p.placedSession("keep running");
    await p.ticks(3);
    await p.m.settle();
    const waiting = await p.placedSession("waiting");
    const id = { principalId: p.m.f.principal.id, sessionId: waiting };
    await p.m.f.store.managed.capacity.reserve(id, 1, new Date());
    expect((await p.session(first)).reasonCode).toBe("yielding_slot");
    await p.close(first);
    await p.ticks(4);
    await p.m.settle();
    expect(await p.state(first)).toBe("closed");
    expect(await p.slots()).toEqual([sibling, waiting]);
    expect(p.producer.sent("waiting")).toHaveLength(1);
    expect(p.stopped).toEqual([]);
  });
});

test("a stuck credential removal leaves other idle slots available after a grace period", async () => {
  await sharedPlacement(async (p) => {
    await p.configure({ limits: { workspacesPerOwner: 1, sessionsPerWorkspace: 2 } });
    const first = await p.placedSession();
    await p.ticks(3);
    const second = await p.placedSession();
    await p.ticks(3);
    await p.m.settle();
    const waiting = await p.placedSession("waiting");
    const id = { principalId: p.m.f.principal.id, sessionId: waiting };
    const reserve = (at: Date) => p.m.f.store.managed.capacity.reserve(id, 1, at);
    await reserve(new Date());
    await reserve(new Date());
    const reasons = async () => (await Promise.all([first, second].map(p.session))).map((s) => s.reasonCode);
    expect((await reasons()).filter(Boolean)).toHaveLength(1);
    await reserve(new Date(Date.now() + 60_000));
    expect(await reasons()).toEqual(["yielding_slot", "yielding_slot"]);
    expect(await p.slots()).toHaveLength(2);
  });
});
