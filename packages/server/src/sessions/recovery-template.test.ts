import { expect, test } from "bun:test";
import { ApiError } from "@pstdio/pocketcoder-contracts";
import { fakeProducer, managedFixture } from "./managed-fixture.test";
import { createSessionRecovery, type PlacementLauncher } from "./recovery";

test("an unsupported template releases its reservation without retrying placement", async () => {
  const producer = fakeProducer();
  const m = await managedFixture(producer.server.port);
  const store = m.f.store;
  const sessionId = crypto.randomUUID();
  const launched: string[] = [];
  const launcher: PlacementLauncher = {
    async create(_principal, _body, key) {
      launched.push(key);
      throw new ApiError("template.provider_unsupported", "The template requires a runtime kind.");
    },
    stop: async () => {},
  };
  try {
    await store.managed.sessions.create(m.keyId, { sessionId, profile: m.profileId, owner: "test-owner" });
    await m.submit(sessionId, "waiting for compute");
    const recovery = createSessionRecovery({ store, launcher });
    await recovery.tick();
    await recovery.tick();
    expect(launched).toHaveLength(1);
    expect(await store.managed.sessions.get(m.keyId, sessionId)).toMatchObject({
      state: "failed",
      reasonCode: "template_unavailable",
    });
    const [reservation] = await m.f.context.db.select().from(m.f.context.tables.managedCapacity);
    expect(reservation?.record).toMatchObject({ state: "released", cleanup: { basis: "never_launched" } });
  } finally {
    await m.f.dispose();
    await producer.server.stop(true);
  }
});
