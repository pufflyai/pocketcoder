import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { ManagedLeaseAuthority } from "@pstdio/pocketcoder-runtime-contracts";
import type { Logger } from "drizzle-orm";
import { drizzle as postgres } from "drizzle-orm/bun-sql";
import { drizzle as pglite } from "drizzle-orm/pglite";
import { bindCompute, managedFixture, provision } from "../managed/fixture.test";
import { managedLeaseActive } from "./managed-lease-authority";

test("managed lease validation reads only the authorized session", async () => {
  const fixture = await managedFixture();
  try {
    const session = await provision(fixture);
    await fixture.store.managed.sessions.create(fixture.keyId, {
      sessionId: randomUUID(),
      profile: fixture.profile.name,
      owner: "another-owner",
    });
    const workspace = await fixture.store.getWorkspace(await bindCompute(fixture));
    if (!workspace?.runtimeRegistration) throw new Error("Missing registered workspace");
    const authority: ManagedLeaseAuthority = {
      principalId: fixture.principal.id,
      sessionId: fixture.sessionId,
      profile: session.profile,
      owner: session.owner,
      group: session.group,
      generation: 1,
      incarnationId: workspace.runtimeRegistration.incarnationId,
      slot: "model",
      issuer: "shared-gateway",
    };
    const sessionReads: unknown[][] = [];
    const logger: Logger = {
      logQuery(query, params) {
        if (query.includes(`from "${fixture.context.schema}"."managed_sessions"`)) sessionReads.push(params);
      },
    };
    const { context } = fixture;
    const db =
      context.driver === "pglite"
        ? pglite({ client: context.client, logger })
        : postgres({ client: context.client, logger });
    const validate = (target: ManagedLeaseAuthority | null) =>
      db.transaction((tx) => managedLeaseActive(tx, context.tables, workspace, target));

    expect(await validate(authority)).toBe(true);
    expect(sessionReads).toEqual([[authority.principalId, authority.sessionId]]);
    expect(await validate({ ...authority, generation: 2 })).toBe(false);
    expect(await validate(null)).toBe(false);
  } finally {
    await fixture.dispose();
  }
});
