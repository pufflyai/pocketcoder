import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createRecordReplay } from "../../recovery/replay-records";
import { managedFixture, provision } from "../managed/fixture.test";

// A database restored from before a purge still holds the session. The journal's purge record
// closes it, removes its events again and leaves its purge pending for the controller to finish.
test("replaying a session purge on an older database closes the session and purges it again", async () => {
  const f = await managedFixture();
  try {
    await provision(f);
    const id = { principalId: f.principal.id, sessionId: f.sessionId };
    const input = { requestId: randomUUID(), message: "private prompt", attachments: [] };
    await f.store.managed.requests.accept(f.keyId, f.sessionId, input, { count: 2, bytes: 1048576 });
    expect((await f.store.managed.history.events(f.keyId, f.sessionId, null, 10)).length).toBeGreaterThan(0);

    const replay = createRecordReplay(f.context);
    const event = { kind: "session_purged" as const, ...id, at: new Date().toISOString() };
    await replay(event);
    await replay(event);

    expect((await f.store.managed.sessions.get(f.keyId, f.sessionId)).state).toBe("closed");
    // Its events are gone, so reading them from the start reports an expired cursor.
    await expect(f.store.managed.history.events(f.keyId, f.sessionId, null, 10)).rejects.toMatchObject({
      code: "events.cursor_expired",
    });
    await expect(f.store.managed.recovery.resume(f.keyId, f.sessionId, new Date())).rejects.toThrow();
    expect(await f.store.managed.purges.pending()).toMatchObject([{ id, closed: false }]);
    expect(await f.store.managed.purges.accept(f.keyId, f.sessionId, new Date())).toMatchObject({
      sessionId: f.sessionId,
      state: "pending",
      acceptedAt: event.at,
    });
  } finally {
    await f.dispose();
  }
});
