import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { Logger } from "drizzle-orm";
import { drizzle as postgres } from "drizzle-orm/bun-sql";
import { drizzle as pglite } from "drizzle-orm/pglite";
import { managedFixture, provision } from "../managed/fixture.test";
import { createExecutionDispatch } from "../workspaces/execution-dispatch";
import { sessionHistorySeed } from "./history-seed";
import { prepareManagedRequests } from "./request-dispatch";
import { sessionWorkFixture } from "./work-fixture.test";

test("dispatch reads only pending requests when a session has settled history", async () => {
  const fixture = await managedFixture();
  try {
    await provision(fixture);
    const request = () => ({ requestId: randomUUID(), message: "run tests", attachments: [] });
    const limits = { count: 8, bytes: 1048576 };
    const ended = request();
    await fixture.store.managed.requests.accept(fixture.keyId, fixture.sessionId, ended, limits);
    await fixture.store.managed.requests.prepare(new Date(Date.now() + 3600000));
    expect(await fixture.store.managed.requests.get(fixture.keyId, fixture.sessionId, ended.requestId)).toMatchObject({
      state: "terminal",
      reasonCode: "dispatch_deadline_exceeded",
    });
    const current = request();
    await fixture.store.managed.requests.accept(fixture.keyId, fixture.sessionId, current, limits);

    const queried: { query: string; params: unknown[] }[] = [];
    const logger: Logger = { logQuery: (query, params) => void queried.push({ query, params }) };
    const { context } = fixture;
    const db =
      context.driver === "pglite"
        ? pglite({ client: context.client, logger })
        : postgres({ client: context.client, logger });
    await prepareManagedRequests({ ...context, db }, new Date());
    const scan = queried.find(
      ({ query }) => query.includes(`from "${context.schema}"."conversation_requests"`) && query.includes("order by"),
    );
    if (!scan) throw new Error("Pending request query was not recorded");
    const rows = await context.sql.query<{ request_id: string }>(scan.query, scan.params);
    expect(rows.map((row) => row.request_id)).toEqual([current.requestId]);
  } finally {
    await fixture.dispose();
  }
});

test("a settled request already sent to this workspace still counts as its first turn", async () => {
  const fixture = await sessionWorkFixture("memory", false, undefined, ["history-seed"]);
  try {
    await fixture.store.managed.sessions.bind({ principalId: fixture.principal.id, sessionId: fixture.sessionId }, 0, {
      workspaceId: fixture.id,
      incarnationId: fixture.runtime.incarnationId,
      generation: 1,
    });
    const request = () => ({ requestId: randomUUID(), message: "run tests", attachments: [] });
    const limits = { count: 8, bytes: 1048576 };
    await fixture.store.managed.requests.accept(fixture.keyId, fixture.sessionId, request(), limits);
    await fixture.store.managed.requests.prepare(new Date());
    const [first] = await fixture.store.executions.pending();
    if (!first) throw new Error("First request was not prepared");
    const { execution } = first.acceptance;
    await fixture.store.executions.claim(execution, new Date());
    expect(await fixture.store.executions.beforeSend(execution, new Date())).toBe(true);
    await fixture.store.executions.observe(execution, first.acceptance.fingerprint, "terminal", 1, new Date(), {
      status: "completed",
      finalResponse: "The first turn is part of the retained history",
    });
    await fixture.store.exports.seal(execution, new Date());
    await fixture.store.executions.acknowledge(execution, first.acceptance.fingerprint, new Date());
    await fixture.store.executions.finalize(execution, new Date());

    const seedBytes = 1;
    const { context } = fixture;
    expect(
      (await sessionHistorySeed(context, context.db, fixture.principal.id, fixture.sessionId, seedBytes)).trimmed,
    ).toBe(true);
    const next = request();
    await fixture.store.managed.requests.accept(fixture.keyId, fixture.sessionId, next, limits);
    await prepareManagedRequests(context, new Date(), seedBytes);
    expect(await fixture.store.managed.requests.get(fixture.keyId, fixture.sessionId, next.requestId)).toMatchObject({
      state: "waiting",
      reasonCode: null,
    });

    const queried: { query: string; params: unknown[] }[] = [];
    const logger: Logger = { logQuery: (query, params) => void queried.push({ query, params }) };
    const db =
      context.driver === "pglite"
        ? pglite({ client: context.client, logger })
        : postgres({ client: context.client, logger });
    const pending = await createExecutionDispatch({ ...context, db }).pending();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.conversationIdentity?.request_id).toBe(next.requestId);
    const scan = queried.find(({ query }) => query.includes(`from "${context.schema}"."conversation_requests"`));
    if (!scan) throw new Error("Execution scan was not recorded");
    const rows = await context.sql.query<{ execution: { conversationIdentity: { request_id: string } } }>(
      scan.query,
      scan.params,
    );
    expect(rows.map(({ execution }) => execution.conversationIdentity.request_id)).toEqual([next.requestId]);
  } finally {
    await fixture.dispose();
  }
});
