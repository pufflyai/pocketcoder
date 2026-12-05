import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { ExecutionRecord } from "@pstdio/pocketcoder-contracts";
import { sessionWorkFixture } from "./work-fixture.test";

const limits = { count: 8, bytes: 1048576 };
const hour = 60 * 60_000;

async function recoveryFixture() {
  const f = await sessionWorkFixture("memory", false, undefined, ["recovery-points"]);
  await f.store.managed.sessions.bind({ principalId: f.principal.id, sessionId: f.sessionId }, 0, {
    workspaceId: f.id,
    incarnationId: f.runtime.incarnationId,
    generation: 1,
  });
  const points = f.store.managed.recoveryPoints;
  // Sends one request and returns its execution with the recovery grant the controller made for it.
  async function send() {
    const requestId = randomUUID();
    await f.store.managed.requests.accept(
      f.keyId,
      f.sessionId,
      { requestId, message: "work", attachments: [] },
      limits,
    );
    await f.store.managed.requests.prepare(new Date());
    const record = (await f.store.executions.pending()).find(
      (row) => row.conversationIdentity?.request_id === requestId,
    ) as ExecutionRecord;
    const workspace = await f.store.getWorkspace(f.id);
    const grant = await points.grant(
      record,
      workspace!,
      `sha256:${requestId}`,
      new Date(Date.now() + hour),
      new Date(),
    );
    await f.store.executions.claim(record.acceptance.execution, new Date());
    return { requestId, record, grant: grant! };
  }
  async function upload(sent: Awaited<ReturnType<typeof send>>, digest: string) {
    expect(await points.claimUpload(sent.grant.id, `sha256:${sent.requestId}`, new Date())).toMatchObject({
      sessionId: f.sessionId,
    });
    await points.uploaded(sent.grant.id, { name: `${sent.grant.id}.tar`, digest, bytes: 10 });
  }
  async function finish(sent: Awaited<ReturnType<typeof send>>, status: string, recoveryPoint?: unknown) {
    const { execution, fingerprint } = sent.record.acceptance;
    await f.store.executions.observe(execution, fingerprint, "terminal", 1, new Date(), {
      status,
      finalResponse: status,
      ...(recoveryPoint ? { recoveryPoint } : {}),
    });
    // The session's next request waits until this one is finalized.
    await f.store.exports.seal(execution, new Date());
    await f.store.executions.acknowledge(execution, fingerprint, new Date());
    await f.store.executions.finalize(execution, new Date());
  }
  return { f, points, send, upload, finish };
}

test("a completed turn commits its point, and later turns without one keep it", async () => {
  const { f, points, send, upload, finish } = await recoveryFixture();
  try {
    const a = await send();
    await upload(a, "sha256:aaaa");
    await finish(a, "completed", { id: a.grant.id, archiveDigest: "sha256:aaaa" });
    expect(await points.latest(f.principal.id, f.sessionId)).toMatchObject({
      id: a.grant.id,
      requestId: a.requestId,
      turnId: a.record.acceptance.execution.requestId,
      workspaceId: f.id,
      generation: 1,
      templateDigest: a.record.acceptance.templateDigest,
      archiveDigest: "sha256:aaaa",
    });

    // B completes without an upload; C uploads but is interrupted. A stays authoritative.
    const b = await send();
    await finish(b, "completed");
    const c = await send();
    await upload(c, "sha256:cccc");
    await finish(c, "interrupted", { id: c.grant.id, archiveDigest: "sha256:cccc" });
    expect((await points.latest(f.principal.id, f.sessionId))?.id).toBe(a.grant.id);

    const malformed = await send();
    await finish(malformed, "completed", { id: "not-a-uuid", archiveDigest: "sha256:other" });
    expect((await points.latest(f.principal.id, f.sessionId))?.id).toBe(a.grant.id);

    // A point whose upload differs from the reported digest is never committed.
    const d = await send();
    await upload(d, "sha256:dddd");
    await finish(d, "completed", { id: d.grant.id, archiveDigest: "sha256:other" });
    expect((await points.latest(f.principal.id, f.sessionId))?.id).toBe(a.grant.id);

    // Uncommitted points are swept with their archives once their grant expired.
    expect(await points.sweep(new Date())).toEqual([]);
    const swept = await points.sweep(new Date(Date.now() + 2 * hour));
    expect(swept.map((row) => row.id).sort()).toEqual([b.grant.id, c.grant.id, d.grant.id, malformed.grant.id].sort());
    expect(swept.find((row) => row.id === c.grant.id)?.archiveName).toBe(`${c.grant.id}.tar`);
    await points.forget(swept.map((row) => row.id));
    expect(await points.sweep(new Date(Date.now() + 2 * hour))).toEqual([]);
  } finally {
    await f.dispose();
  }
});

test("a grant opens one upload and expires; old points are retired past retention", async () => {
  const { f, points, send, upload, finish } = await recoveryFixture();
  try {
    const a = await send();
    expect(await points.claimUpload(a.grant.id, "sha256:wrong", new Date())).toBeNull();
    expect(await points.claimUpload(a.grant.id, `sha256:${a.requestId}`, new Date(Date.now() + 2 * hour))).toBeNull();
    await upload(a, "sha256:aaaa");
    expect(await points.claimUpload(a.grant.id, `sha256:${a.requestId}`, new Date())).toBeNull();
    await finish(a, "completed", { id: a.grant.id, archiveDigest: "sha256:aaaa" });
    await points.grantRestore(a.grant.id, "sha256:restore", new Date(Date.now() + hour));
    expect(await points.claimRestore(a.grant.id, "sha256:restore", new Date())).toMatchObject({ id: a.grant.id });
    expect(await points.claimRestore(a.grant.id, "sha256:restore", new Date())).toBeNull();

    const committed = [a];
    for (let i = 0; i < 2; i++) {
      const next = await send();
      await upload(next, `sha256:${i}`);
      await finish(next, "completed", { id: next.grant.id, archiveDigest: `sha256:${i}` });
      committed.push(next);
    }
    // The newest point and the one before it stay; the oldest is retired.
    expect((await points.latest(f.principal.id, f.sessionId))?.id).toBe(committed[2]?.grant.id);
    expect((await points.sweep(new Date())).map((row) => row.id)).toEqual([a.grant.id]);

    // A closed session cannot resume, so none of its points are kept.
    await f.store.managed.sessions.close(f.keyId, f.sessionId, new Date());
    expect((await points.sweep(new Date())).map((row) => row.id).sort()).toEqual(
      committed.map((sent) => sent.grant.id).sort(),
    );
  } finally {
    await f.dispose();
  }
});

test("an expired point claimed for cleanup cannot commit during settlement", async () => {
  const { f, points, send, upload, finish } = await recoveryFixture();
  try {
    const sent = await send();
    await upload(sent, "sha256:staged");
    const expired = new Date(Date.now() + 2 * hour);
    expect((await points.sweep(expired)).map((row) => row.id)).toEqual([sent.grant.id]);
    await finish(sent, "completed", { id: sent.grant.id, archiveDigest: "sha256:staged" });
    expect(await points.latest(f.principal.id, f.sessionId)).toBeNull();
    await points.forget([sent.grant.id]);
    expect(await points.sweep(expired)).toEqual([]);
  } finally {
    await f.dispose();
  }
});
