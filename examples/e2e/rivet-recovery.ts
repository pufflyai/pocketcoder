// Live check (PC-224): lightweight Rivet workspaces recover on another worker, fence a stale
// worker, sleep and wake, purge every generation (also after a database restore), and leave
// nothing behind. Run on a host with Docker: `bun run example:e2e:rivet-recovery`.
import assert from "node:assert/strict";
import { waitFor } from "./local-process";
import { rivetRecoveryFixture } from "./rivet-recovery-fixture";
import { sleepAndWake } from "./rivet-recovery-idle";
import { workerLoss } from "./rivet-recovery-loss";
import { purge } from "./rivet-recovery-purge";

const live = await rivetRecoveryFixture();
try {
  // Each phase prints its evidence as soon as it passes.
  const loss = await workerLoss(live);
  console.log(JSON.stringify({ workerLoss: loss }, null, 2));
  const idle = await sleepAndWake(live);
  console.log(JSON.stringify({ sleepAndWake: idle }, null, 2));
  console.log(JSON.stringify({ purge: await purge(live, loss.sessions) }, null, 2));

  // Closing the last chats leaves no actor on the Engine and no saved files on the controller.
  for (const session of [loss.sessions.b, idle.sessions.c]) await live.consumer.close("user", session);
  await waitFor(async () => (await live.actors()).length === 0, 180_000, "no actors left");
  await waitFor(async () => (await live.archives()).length === 0, 180_000, "no saved files left");
  assert.deepEqual(await live.actors(), []);
  console.log(JSON.stringify({ cleanup: { actors: 0, archives: 0 } }));
} catch (error) {
  for (const line of live.logs()) console.error(line);
  throw error;
} finally {
  await live.close();
}
