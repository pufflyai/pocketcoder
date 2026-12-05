import { expect, test } from "bun:test";
import { fakeProducer, managedFixture } from "./managed-fixture.test";

// An agent process can restart on the same compute after a cancel or a service restart. Each
// request therefore carries the committed history, and the adapter ignores it while its own
// session is alive.
test("every request carries the completed history, without turns that did not complete", async () => {
  const producer = fakeProducer();
  const m = await managedFixture(producer.server.port);
  try {
    const sessionId = await m.session();
    await m.submit(sessionId, "complete first");
    await m.settle();
    const interrupted = await m.submit(sessionId, "run and stop");
    await m.settle();
    await m.f.store.managed.requests.cancel(m.keyId, sessionId, interrupted, new Date());
    await m.settle();
    expect((await m.request(sessionId, interrupted)).outcome).toBe("interrupted");
    await m.submit(sessionId, "complete third");
    await m.settle();

    expect(producer.sent("complete third")[0]?.priorMessages).toEqual([
      { role: "user", content: "complete first" },
      { role: "assistant", content: "done:complete first" },
    ]);
    expect(producer.sent("complete first")[0]?.priorMessages).toBeUndefined();
    // The interrupted turn stays in the session's history for clients and operators.
    const history = await m.f.store.managed.history.history(m.keyId, sessionId, null, 50);
    expect(history.records.map((record) => record.status)).toEqual(["completed", "interrupted", "completed"]);
  } finally {
    await m.f.dispose();
    producer.server.stop(true);
  }
});
