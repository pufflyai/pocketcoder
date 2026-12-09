// Worker loss. Two chats share one actor on the first worker. Each completes a turn that writes a
// file; then chat A starts a turn that writes a draft and never finishes. The first worker goes
// offline, and both chats continue on a second worker from their last completed turns. Then the
// first worker comes back as a stale writer, and nothing it holds reaches the controller.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { holdPrompt, RECALL_PROMPT, readBackPrompt } from "../harnesses/pi/fake-gateway";
import { waitFor } from "./local-process";
import type { RivetRecoveryFixture } from "./rivet-recovery-fixture";

const write = (file: string, text: string) => `Write ${file} containing: ${text}, then read it back.`;
const recalled = (file: string, text: string) => `You asked me to write ${file} containing: ${text}`;

export async function workerLoss(live: RivetRecoveryFixture) {
  const a = (await live.consumer.startSession("chat", "alice", randomUUID(), "team-1")).sessionId;
  const b = (await live.consumer.startSession("chat", "alice", randomUUID(), "team-1")).sessionId;
  assert.equal(await live.reply(a, write("note.txt", "orbit-42"), "A writes"), "Read back: orbit-42");
  assert.equal(await live.reply(b, write("b.txt", "nova-7"), "B writes"), "Read back: nova-7");
  const before = await live.actors();
  assert.equal(before.length, 1, "both chats share one actor");

  // The draft is written in the VM, then the turn waits on the model forever.
  const held = await live.consumer.ask("user", a, holdPrompt("draft.txt", "unsaved"));
  await waitFor(async () => live.held() === 1, 60_000, "the held turn's write");
  const oldLeases = live.lease.leases();
  await live.addWorker();
  const [first] = live.workers;
  await first?.pause();
  const offlineAt = Date.now();

  const interrupted = await live.settled(a, held.requestId, "interrupted turn");
  assert.notEqual(interrupted.outcome, "completed");
  const lossMs = Date.now() - offlineAt;
  assert.equal(await live.reply(a, readBackPrompt("note.txt"), "A reads its file"), "Read back: orbit-42");
  const restoreMs = Date.now() - offlineAt;
  assert.match(String(await live.reply(a, readBackPrompt("draft.txt"), "A reads its draft")), /No such file/);
  assert.equal(await live.reply(a, RECALL_PROMPT, "A recalls"), recalled("note.txt", "orbit-42"));
  assert.equal(await live.reply(b, readBackPrompt("b.txt"), "B reads its file"), "Read back: nova-7");
  assert.equal(await live.reply(b, RECALL_PROMPT, "B recalls"), recalled("b.txt", "nova-7"));
  const after = await live.actors();
  assert.equal(after.length, 1, "both chats share one replacement actor");
  assert.ok(!before.includes(after[0] as string), "the replacement is a new actor");

  // The old generation's model access is revoked; the new one has its own leases.
  for (const old of oldLeases) assert.equal(await live.gatewayAccepts(old.credential), false, "old lease");
  const fresh = live.lease.leases().filter((row) => !oldLeases.some((old) => old.credential === row.credential));
  assert.ok(fresh.length && fresh.every((row) => row.generation > 1), JSON.stringify(fresh));

  // The first worker comes back with the old actor, its draft and its open turn.
  const history = async () => JSON.stringify((await live.api.sessions.snapshot(a)).records);
  const recorded = await history();
  await first?.resume();
  await waitFor(async () => !(await live.actors()).some((id) => before.includes(id)), 120_000, "old actor gone");
  await Bun.sleep(15_000);
  assert.equal(await history(), recorded, "the stale worker changed nothing in A's history");
  assert.equal((await live.api.requests.get(a, held.requestId)).outcome, interrupted.outcome);
  assert.match(String(await live.reply(a, readBackPrompt("draft.txt"), "A's draft stays unsaved")), /No such file/);
  assert.deepEqual(await live.actors(), after, "only the replacement actor remains");
  // The write of the interrupted turn ran once and was never repeated.
  assert.equal(live.held(), 1);
  return {
    sessions: { a, b },
    interrupted: interrupted.outcome,
    lossMs,
    restoreMs,
    actors: { before, after },
    leases: { revoked: oldLeases.length, fresh: fresh.map((row) => row.generation) },
  };
}
