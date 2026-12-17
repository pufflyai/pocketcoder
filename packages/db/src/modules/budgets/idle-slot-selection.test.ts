import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { bindCompute, managedFixture, provision } from "../managed/fixture.test";
import { idleSlotCandidate } from "./idle-slot-selection";

test("only a ready, current binding with no pending work can give up its slot", async () => {
  const f = await managedFixture();
  try {
    await provision(f);
    await bindCompute(f);
    const { sessions, recovery, requests } = f.store.managed;
    const { db, tables } = f.context;
    const [capacity] = await db.select().from(tables.managedCapacity);
    const binding = await sessions.binding(f.keyId, f.sessionId);
    if (!capacity || !binding) throw new Error("Missing session placement");
    const select = (incarnationId = binding.incarnationId, snapshot = capacity) =>
      db.transaction((tx) => idleSlotCandidate(f.context, tx, snapshot, incarnationId, new Date()));
    const id = { principalId: f.principal.id, sessionId: f.sessionId };
    expect(await select()).toBeUndefined();
    await recovery.transition(id, "ready", null);
    expect(await select()).toMatchObject({ row: id });
    expect(await select(randomUUID())).toBeUndefined();
    const stale = structuredClone(capacity);
    for (const slot of stale.record.sessions) slot.generation++;
    expect(await select(binding.incarnationId, stale)).toBeUndefined();
    await recovery.resume(f.keyId, f.sessionId, new Date());
    expect(await select()).toBeUndefined();
    await recovery.transition(id, "ready", null);
    expect(await select()).toMatchObject({ row: id });
    await requests.accept(
      f.keyId,
      f.sessionId,
      { requestId: randomUUID(), message: "run", attachments: [] },
      { count: 8, bytes: 1048576 },
    );
    expect(await select()).toBeUndefined();
  } finally {
    await f.dispose();
  }
});
