// Live check: the managed-session contract on self-hosted E2B with Rivet/Pi, driven by the
// public-SDK reference consumer. See e2b-live-fixture.ts for the host it needs.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { type managed, PocketCoderClient } from "@pstdio/pocketcoder-sdk";
import { ManagedRuntimeConsumer } from "../clients/managed-runtime/consumer";
import { PI_INTERRUPT_PROMPT } from "../harnesses/pi/fake-gateway";
import { e2bLiveFixture, GATEWAY_POLICY } from "./e2b-live-fixture";
import { waitFor } from "./local-process";

const live = await e2bLiveFixture();
const evidence: Record<string, unknown> = {};
const token = () => `pocketcoder-doctor-${randomUUID()}`;
const ask = (value: string) => `Reply with exactly this diagnostic token: ${value}`;
const sha256 = (bytes: string | Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

async function configure(template: { name: string }) {
  const keyFile = resolve(live.tempDir, "consumer.token");
  const tokenFile = resolve(live.tempDir, "issuer.token");
  const principalsFile = resolve(live.tempDir, "principals.json");
  await writeFile(tokenFile, live.lease.config.authorization.replace(/^Bearer /, ""));
  const principal = {
    name: "consumer",
    scopes: ["sessions:read", "sessions:write"],
    templates: [template.name],
    key: { target: { kind: "file", path: keyFile } },
    issuers: {
      [GATEWAY_POLICY]: { url: live.lease.config.url, tokenFile, policy: live.lease.config.policy, revoke: false },
    },
    profiles: {
      // One shared VM per owner, holding two sessions of the same group.
      chat: {
        template: template.name,
        issuer: GATEWAY_POLICY,
        placement: "shared",
        limits: { workspacesPerOwner: 1, sessionsPerWorkspace: 2 },
      },
    },
  };
  await writeFile(principalsFile, JSON.stringify({ principals: [principal] }));
  return { keyFile, principalsFile };
}

let finishSessions: (() => Promise<void>) | undefined;
let cleanupFailed = false;
try {
  const template = await live.rivetTemplate();
  const { keyFile, principalsFile } = await configure(template);
  const { baseUrl } = await live.startController(template.directory, { POCKETCODER_PRINCIPALS_FILE: principalsFile });
  const api = new PocketCoderClient({ baseUrl, apiKey: (await Bun.file(keyFile).text()).trim() });
  const consumer = new ManagedRuntimeConsumer(api, { canUse: () => true });
  const sessions = new Set<string>();
  async function startSession(owner: string, group: string) {
    const session = await consumer.startSession("chat", owner, randomUUID(), group);
    sessions.add(session.sessionId);
    return session;
  }
  async function closeSession(sessionId: string) {
    await consumer.close("user", sessionId);
    sessions.delete(sessionId);
  }
  async function stopSessions() {
    finishSessions = undefined;
    try {
      const results = await Promise.allSettled([...sessions].map(closeSession));
      const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
      if (errors.length) throw new AggregateError(errors, "Could not close the managed sessions");
      await waitFor(async () => (await live.vms()).length === 0, 180_000, "managed VM cleanup");
    } catch (error) {
      cleanupFailed = true;
      throw error;
    }
  }
  finishSessions = stopSessions;
  const request = (sessionId: string, requestId: string) => api.requests.get(sessionId, requestId);
  async function settled(sessionId: string, requestId: string, label: string) {
    let current: managed.Request | undefined;
    await waitFor(
      async () => {
        current = await request(sessionId, requestId);
        return current.state === "terminal" && current.collection.state === "settled";
      },
      300_000,
      label,
    );
    return current as managed.Request;
  }
  async function completed(sessionId: string, message: string, label: string, attachments: string[] = []) {
    const accepted = await consumer.ask("user", sessionId, message, { attachments });
    const done = await settled(sessionId, accepted.requestId, label);
    assert.equal(done.outcome, "completed", `${label}: ${JSON.stringify(done)}`);
    return done;
  }
  const vmOf = async () => (await live.vms()).map((vm) => vm.sandboxId).sort();

  // Queue before placement, then replay the acceptance as a client that lost the reply.
  const a = await startSession("alice", "team-1");
  const oldCursor = (await api.sessions.conversation(a.sessionId)).cursor;
  const brief = new TextEncoder().encode("Brief for session A");
  const upload = await consumer.attach("user", a.sessionId, {
    inputId: randomUUID(),
    name: "brief.txt",
    mediaType: "text/plain",
    bytes: brief,
  });
  const tokenA = token();
  const first = await consumer.ask("user", a.sessionId, ask(tokenA));
  const replay = await consumer.ask("user", a.sessionId, ask(tokenA), { requestId: first.requestId });
  assert.equal(replay.turnId, first.turnId, "a replayed acceptance returns the same turn");
  evidence.queuedBeforePlacement = first.state;
  const withFile = await consumer.ask("user", a.sessionId, "Summarize the attached brief.", {
    attachments: [upload.inputId],
  });
  const doomed = await consumer.ask("user", a.sessionId, "This queued request is canceled.");
  await api.requests.cancel(a.sessionId, doomed.requestId);
  assert.equal((await settled(a.sessionId, doomed.requestId, "canceled request")).outcome, "canceled");
  assert.equal((await settled(a.sessionId, first.requestId, "first request")).finalResponse, tokenA);
  assert.equal((await settled(a.sessionId, withFile.requestId, "attachment request")).outcome, "completed");
  const resumed = await api.sessions.conversation(a.sessionId, { after: oldCursor });
  assert.ok(
    resumed.reset || resumed.requests.some((r) => r.requestId === first.requestId && r.state === "terminal"),
    "an old cursor still reaches the finished request",
  );
  evidence.oldCursor = { reset: resumed.reset, requests: resumed.requests.length };

  // A sibling shares the owner's VM; another owner gets its own.
  const b = await startSession("alice", "team-1");
  await completed(b.sessionId, "Write b.txt containing: sibling B", "sibling turn");
  const c = await startSession("carol", "team-x");
  await completed(c.sessionId, ask(token()), "other owner turn");
  // Carol's agent publishes a generated file; the controller retains an immutable copy.
  const report = `Report for carol ${randomUUID()}`;
  const publishing = await completed(c.sessionId, `Publish report.txt containing: ${report}`, "publication turn");
  const [generated] = (await api.files.exports(c.sessionId, publishing.requestId)).items;
  assert.equal(generated?.sha256, sha256(report), JSON.stringify(generated));
  const placed = await vmOf();
  assert.equal(placed.length, 2, "alice's two sessions share one VM and carol has her own");
  evidence.sharedPlacement = placed;

  // While both siblings are busy, a third waits at the owner's capacity. Idle siblings would be
  // drained to make room instead. It runs once B closes, and A keeps working.
  const busyA = await consumer.ask("user", a.sessionId, PI_INTERRUPT_PROMPT);
  const busyB = await consumer.ask("user", b.sessionId, PI_INTERRUPT_PROMPT);
  const running = async (sessionId: string, requestId: string) =>
    (await request(sessionId, requestId)).state === "running";
  await waitFor(
    async () => (await running(a.sessionId, busyA.requestId)) && (await running(b.sessionId, busyB.requestId)),
    120_000,
    "busy siblings",
  );
  const d = await startSession("alice", "team-1");
  const waiting = await consumer.ask("user", d.sessionId, ask(token()));
  await Bun.sleep(20_000);
  const held = await request(d.sessionId, waiting.requestId);
  assert.ok(
    held.state === "accepted" || held.state === "waiting",
    `the third sibling waits for capacity (was ${held.state})`,
  );
  evidence.atCapacity = held.state;
  await api.requests.cancel(a.sessionId, busyA.requestId);
  assert.equal((await settled(a.sessionId, busyA.requestId, "busy A canceled")).outcome, "canceled");
  await closeSession(b.sessionId);
  assert.equal((await settled(d.sessionId, waiting.requestId, "waiting sibling")).outcome, "completed");
  const latestA = token();
  await completed(a.sessionId, ask(latestA), "A after B closed");
  const closedB = await api.sessions.conversation(b.sessionId);
  assert.equal(closedB.session.state, "closed");
  assert.ok(
    closedB.requests.some((r) => r.finalResponse === "Saved b.txt"),
    "B's history outlives its close",
  );

  // Another group of the same owner replaces the shared VM. A's history and file survive it.
  const before = await vmOf();
  const e = await startSession("alice", "team-2");
  await completed(e.sessionId, ask(token()), "replacement group turn");
  const after = await vmOf();
  assert.equal(after.length, 2);
  assert.notDeepEqual(after, before, "the other group got fresh compute");
  const repeat = await completed(a.sessionId, "Repeat the earlier diagnostic token.", "A on replaced compute");
  assert.equal(repeat.finalResponse, latestA, "A's history reaches the new VM");
  const kept = await api.files.get(a.sessionId, upload.inputId);
  assert.equal(kept.reference.sha256, sha256(brief), "the attachment keeps its digest across compute");
  evidence.replacement = { before, after, repeated: repeat.finalResponse, attachment: kept.reference.sha256 };

  await stopSessions();
  const retained = new TextDecoder().decode(await api.files.content(c.sessionId, generated.exportId));
  assert.equal(retained, report, "the generated file is still readable after its VM is gone");
  evidence.generatedFile = { name: generated.name, sha256: generated.sha256, readAfterStop: true };
  console.log(JSON.stringify({ revision: await live.revision(), template: template.alias, ...evidence }, null, 2));
} finally {
  try {
    await finishSessions?.();
  } finally {
    try {
      await live.close();
    } finally {
      if (cleanupFailed) await live.destroyOwnedVms();
    }
  }
}
