// Entry point of the release upgrade probe: `bun release-probe.ts <action>`. It is not a test file,
// so `bun test` does not run it. The helpers it imports are test files because they use the testkit.
// `scripts/upgrade/rollback.test.ts` runs it in a checkout of the previous release and in this
// tree, against the same database, and prints the result of each action as one JSON line.
import { cutover, replay } from "./release-cutover.test";
import { seed } from "./release-seed.test";
import { observe } from "./release-view.test";

const actions = { seed, observe, cutover, replay };

if (import.meta.main) {
  const action = process.argv[2] as keyof typeof actions;
  const root = process.env.PROBE_ROOT;
  if (!actions[action] || !root) throw new Error(`Usage: PROBE_ROOT=<folder> release-probe <${Object.keys(actions)}>`);
  const result = await actions[action]({
    root,
    databaseUrl: process.env.PROBE_DATABASE_URL || undefined,
    pgliteDir: process.env.PROBE_PGLITE_DIR || undefined,
  });
  console.log(JSON.stringify(result));
  // Fixture servers and the supervisor child are closed; do not wait for idle handles.
  process.exit(0);
}
