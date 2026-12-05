// Purge. Chat A used two workspaces: its first actor was lost with its worker. Purging A removes
// both generations, its saved files and its history; sibling B moves to a new actor with its own
// files. A controller restart interrupts the purge and a retry after a lost reply returns the same
// receipt. Then the database goes back to a backup taken before the purge, and A stays deleted.
import assert from "node:assert/strict";
import { PocketCoderError } from "@pstdio/pocketcoder-sdk";
import { RECALL_PROMPT, readBackPrompt } from "../harnesses/pi/fake-gateway";
import { waitFor } from "./local-process";
import type { RivetRecoveryFixture } from "./rivet-recovery-fixture";

type Receipt = Awaited<ReturnType<RivetRecoveryFixture["api"]["sessions"]["purge"]>>;
const ids = (receipt: Receipt) => receipt.workspaces.map((workspace) => workspace.workspaceId).sort();

async function completedPurge(live: RivetRecoveryFixture, sessionId: string) {
  let receipt: Receipt | undefined;
  await waitFor(
    async () => {
      receipt = await live.api.sessions.purge(sessionId);
      return receipt.state === "completed";
    },
    300_000,
    "purge",
  );
  return receipt as Receipt;
}

// A is gone for good: no history, no saved files, no actor on any of its workspaces.
async function assertDeleted(live: RivetRecoveryFixture, a: string, workspaces: string[]) {
  assert.deepEqual((await live.api.sessions.history(a)).records, [], "A's history is gone");
  const resumed = await live.api.sessions.resume(a).catch((error: unknown) => error);
  assert.ok(resumed instanceof PocketCoderError && resumed.code === "session.closed", "A cannot come back");
  assert.deepEqual(
    (await live.archives()).filter((name) => name.startsWith(a)),
    [],
    "A's saved files are gone",
  );
  const left = (await live.inventory()).filter((actor) => workspaces.includes(actor.workspaceId));
  assert.deepEqual(left, [], "no actor remains for A's workspaces");
}

export async function purge(live: RivetRecoveryFixture, { a, b }: { a: string; b: string }) {
  // The backup an operator restores later. It still shows A and B on one ready actor.
  const backedUp = (await live.inventory()).map((actor) => actor.id);
  await live.postgres.dump();
  const accepted = await live.api.sessions.purge(a);
  // The controller stops before the purge can finish; the retry after its restart is the same purge.
  await live.stopController();
  await live.startController();
  const retried = await live.api.sessions.purge(a);
  assert.deepEqual([retried.acceptedAt, ids(retried)], [accepted.acceptedAt, ids(accepted)]);
  const receipt = await completedPurge(live, a);
  assert.equal(receipt.acceptedAt, accepted.acceptedAt);
  assert.equal(receipt.workspaces.length, 2, "the receipt names both generations' workspaces");
  await assertDeleted(live, a, ids(receipt));

  // B was drained off the purged actor and continues on a new one with its own files and history.
  assert.equal(await live.reply(b, readBackPrompt("b.txt"), "B after A's purge"), "Read back: nova-7");
  assert.equal(await live.reply(b, RECALL_PROMPT, "B recalls"), "You asked me to write b.txt containing: nova-7");
  const placedAfterPurge = (await live.inventory()).filter((actor) => !backedUp.includes(actor.id));
  assert.equal(placedAfterPurge.length, 1, "B runs on one new actor");

  // The database goes back to before the purge. The deletion journal replays it at start.
  await live.stopController();
  await live.postgres.restore();
  await live.startController();
  const replayed = await completedPurge(live, a);
  await assertDeleted(live, a, ids(replayed));
  assert.equal(await live.reply(b, readBackPrompt("b.txt"), "B after the restore"), "Read back: nova-7");
  // An actor created after the backup is unknown to the restored controller. Its reconnect is
  // refused, so it destroys itself instead of staying behind.
  const known = async () => {
    const workspaces = new Set((await live.inventory()).map((actor) => actor.workspaceId));
    for (const actor of placedAfterPurge) if (workspaces.has(actor.workspaceId)) return false;
    return true;
  };
  await waitFor(known, 180_000, "actors created after the backup to go away");
  return {
    receipt: { workspaces: ids(receipt), acceptedAt: receipt.acceptedAt, completedAt: receipt.completedAt },
    replayed: { workspaces: ids(replayed), completedAt: replayed.completedAt },
    removedAfterRestore: placedAfterPurge.map((actor) => actor.id),
  };
}
