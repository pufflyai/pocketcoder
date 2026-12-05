// Sleep and wake. Two chats of the "warm" profile share one actor. After the profile's warm period
// without turns the controller releases the actor. The next turns of both chats arrive together
// and wake them onto one new actor with their saved files. Closing one chat keeps the other.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readBackPrompt } from "../harnesses/pi/fake-gateway";
import { waitFor } from "./local-process";
import type { RivetRecoveryFixture } from "./rivet-recovery-fixture";

const write = (file: string, text: string) => `Write ${file} containing: ${text}, then read it back.`;

export async function sleepAndWake(live: RivetRecoveryFixture) {
  const existing = await live.actors();
  const added = async () => (await live.actors()).filter((id) => !existing.includes(id));
  const c = (await live.consumer.startSession("warm", "bob", randomUUID(), "team-1")).sessionId;
  const d = (await live.consumer.startSession("warm", "bob", randomUUID(), "team-1")).sessionId;
  assert.equal(await live.reply(c, write("c.txt", "comet-3"), "C writes"), "Read back: comet-3");
  assert.equal(await live.reply(d, write("d.txt", "dune-9"), "D writes"), "Read back: dune-9");
  const warm = await added();
  assert.equal(warm.length, 1, "both chats share one actor");

  const idleAt = Date.now();
  await waitFor(async () => (await added()).length === 0, 180_000, "idle actor released");
  const releaseMs = Date.now() - idleAt;
  const asleep = { c: (await live.api.sessions.get(c)).state, d: (await live.api.sessions.get(d)).state };

  // Both chats wake at once and land on one new actor with their own files.
  const wakeAt = Date.now();
  const [readC, readD] = await Promise.all([
    live.reply(c, readBackPrompt("c.txt"), "C wakes"),
    live.reply(d, readBackPrompt("d.txt"), "D wakes"),
  ]);
  const wakeMs = Date.now() - wakeAt;
  assert.deepEqual([readC, readD], ["Read back: comet-3", "Read back: dune-9"]);
  const woken = await added();
  assert.equal(woken.length, 1, "one actor serves both woken chats");
  assert.ok(!warm.includes(woken[0] as string), "the woken chats run on a new actor");

  // Closing D keeps C on its actor, inside C's warm period. D's saved files go with the next sweep.
  const saved = (session: string) => async () => (await live.archives()).filter((name) => name.startsWith(session));
  assert.ok((await saved(d)()).length > 0);
  await live.consumer.close("user", d);
  assert.equal(await live.reply(c, readBackPrompt("c.txt"), "C after D closed"), "Read back: comet-3");
  assert.deepEqual(await added(), woken, "C stays on the same actor");
  await waitFor(async () => (await saved(d)()).length === 0, 120_000, "D's saved files removed");
  assert.ok((await saved(c)()).length > 0, "C keeps its saved files");
  return { sessions: { c, d }, asleep, releaseMs, wakeMs, actors: { warm, woken } };
}
