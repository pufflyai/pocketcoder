// Live check (PC-224): lightweight Rivet workspaces recover on another worker and fence a stale
// worker. Run on a host with Docker: `bun run example:e2e:rivet-recovery`.
import { rivetRecoveryFixture } from "./rivet-recovery-fixture";
import { workerLoss } from "./rivet-recovery-loss";

const live = await rivetRecoveryFixture();
try {
  const evidence = { workerLoss: await workerLoss(live) };
  console.log(JSON.stringify(evidence, null, 2));
} catch (error) {
  for (const line of live.logs()) console.error(line);
  throw error;
} finally {
  await live.close();
}
