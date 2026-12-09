import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { Logger } from "drizzle-orm";
import { drizzle as postgres } from "drizzle-orm/bun-sql";
import { drizzle as pglite } from "drizzle-orm/pglite";
import { managedFixture, provision } from "../managed/fixture.test";
import { createManagedRecovery } from "./recovery";

test("placement reads a shared profile once and retains each session's open request count", async () => {
  const fixture = await managedFixture();
  try {
    await provision(fixture);
    const counts = new Map<string, number>([
      [fixture.sessionId, 1],
      [randomUUID(), 2],
      [randomUUID(), 1],
    ]);
    for (const [sessionId, count] of counts) {
      if (sessionId !== fixture.sessionId) {
        await fixture.store.managed.sessions.create(fixture.keyId, {
          sessionId,
          profile: fixture.profile.name,
          owner: sessionId,
        });
      }
      for (let request = 0; request < count; request++) {
        await fixture.store.managed.requests.accept(
          fixture.keyId,
          sessionId,
          { requestId: randomUUID(), message: "run tests", attachments: [] },
          { count: 8, bytes: 1048576 },
        );
      }
    }
    let profileReads = 0;
    const logger: Logger = {
      logQuery(query) {
        if (query.includes(`from "${fixture.context.schema}"."managed_profiles"`)) profileReads++;
      },
    };
    const { context } = fixture;
    const db =
      context.driver === "pglite"
        ? pglite({ client: context.client, logger })
        : postgres({ client: context.client, logger });
    const candidates = await createManagedRecovery({ ...context, db }).candidates();
    expect(new Map(candidates.map((candidate) => [candidate.id.sessionId, candidate.openRequests]))).toEqual(counts);
    expect(new Set(candidates.map((candidate) => candidate.templateDigest))).toEqual(
      new Set([fixture.profile.templateDigest]),
    );
    expect(profileReads).toBe(1);
  } finally {
    await fixture.dispose();
  }
});
