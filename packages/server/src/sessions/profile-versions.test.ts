import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { managed } from "@pstdio/pocketcoder-contracts";
import { fakeProducer, managedFixture } from "./managed-fixture.test";

test("two profiles serve sessions pinned to different versions of one template", async () => {
  const producer = fakeProducer();
  const first = await managedFixture(producer.server.port);
  try {
    const second = await first.launch(undefined, "2.0.0");
    try {
      const sessionOne = await first.session();
      const sessionTwo = randomUUID();
      const { store, principal } = first.f;
      const older = first.f.runtime.template;
      const newer = second.runtime.template;
      await store.publishTemplate(first.keyId, newer.manifest);
      await store.managed.profiles.reconcile(
        principal.id,
        {
          [first.profileId]: managed.ProfileConfigSchema.parse({
            template: older.name,
            templateVersion: older.version,
          }),
          newer: managed.ProfileConfigSchema.parse({ template: newer.name, templateVersion: newer.version }),
        },
        {},
      );
      await store.managed.sessions.create(first.keyId, {
        sessionId: sessionTwo,
        profile: "newer",
        owner: "test-owner",
      });
      await store.managed.sessions.bind({ principalId: principal.id, sessionId: sessionTwo }, 0, {
        workspaceId: second.id,
        incarnationId: second.runtime.incarnationId,
        generation: 1,
      });
      const oldRequest = await first.submit(sessionOne, "complete old");
      const newRequest = await first.submit(sessionTwo, "complete new");
      await first.settle();
      expect((await first.request(sessionOne, oldRequest)).outcome).toBe("completed");
      expect((await first.request(sessionTwo, newRequest)).outcome).toBe("completed");
    } finally {
      await second.dispose();
    }
  } finally {
    await first.f.dispose();
    await producer.server.stop(true);
  }
});
