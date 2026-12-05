import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type SaveFile, waitForResult } from "./collect";
import { startRemoteTestsController } from "./controller-fixture";
import { cancelRun, createRun, readExecution, startJob } from "./jobs";

let fixture: Awaited<ReturnType<typeof startRemoteTestsController>>;
beforeAll(async () => {
  fixture = await startRemoteTestsController();
}, 300_000);
afterAll(async () => {
  await fixture?.stop();
});

const saver =
  (folder: string): SaveFile =>
  async (path, value) => {
    const file = join(fixture.root, folder, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, value);
    return file;
  };

// The repository's `test.sh` passes at its first commit and exits 4 at the second. Each job
// also writes a named artifact, so the test can check it survives the workspace.
async function start(revision: string, command: string, timeoutSeconds = 300) {
  const record = await createRun(fixture.api, {
    template: fixture.template,
    repository: "app",
    source: { revision, baseRef: "origin/main", baseSha: fixture.git.passing },
    command,
    artifacts: ["reports"],
    timeoutSeconds,
  });
  return startJob(fixture.api, record);
}
const job = "mkdir -p reports && echo report > reports/result.txt && sh test.sh";

test("a job's exit code, log and named artifact can be collected again later", async () => {
  const [passing, failing] = await Promise.all([
    start(fixture.git.passing, job),
    start(fixture.git.failing, `${job} && echo unreachable`),
  ]);
  const [passed, failed] = await Promise.all([
    waitForResult(fixture.api, passing, saver("first")),
    waitForResult(fixture.api, failing, saver("first")),
  ]);
  expect(passed).toMatchObject({ status: "passed", exitCode: 0, mergeBase: fixture.git.passing });
  expect(failed).toMatchObject({ status: "failed", exitCode: 4, artifactsCompleteness: "complete" });
  expect(failed.tail).toContain("tests failed");
  expect(failed.tail).not.toContain("unreachable");
  const names = failed.artifacts.map((artifact) => artifact.name).sort();
  expect(names).toEqual(["outputs/job.log", "outputs/remote-test.json", "outputs/reports/result.txt"]);

  // A client that reconnects later gets the same failure, log and artifacts.
  const again = await waitForResult(fixture.api, failing, saver("again"));
  expect(again).toMatchObject({ status: "failed", exitCode: 4, logDigest: failed.logDigest });
  expect(again.artifacts.map(({ name, digest }) => ({ name, digest }))).toEqual(
    failed.artifacts.map(({ name, digest }) => ({ name, digest })),
  );
}, 300_000);

test("a canceled job and a job past its time limit report so, with their artifacts", async () => {
  const [canceled, slow] = await Promise.all([
    start(fixture.git.passing, `${job} && sleep 600`),
    start(fixture.git.passing, `${job} && sleep 600`, 5),
  ]);
  while ((await readExecution(fixture.api, canceled)).phase !== "running") await Bun.sleep(500);
  await cancelRun(fixture.api, canceled);
  const [stopped, timedOut] = await Promise.all([
    waitForResult(fixture.api, canceled, saver("cancel")),
    waitForResult(fixture.api, slow, saver("timeout")),
  ]);
  expect(stopped.status).toBe("canceled");
  expect(timedOut).toMatchObject({ status: "timed_out", exitCode: 124 });
  for (const result of [stopped, timedOut])
    expect(result.artifacts.map((artifact) => artifact.name)).toContain("outputs/reports/result.txt");
}, 300_000);

test("a revision the repository does not have fails before any job starts", async () => {
  const record = await createRun(fixture.api, {
    template: fixture.template,
    repository: "app",
    source: { revision: "0".repeat(40), baseRef: "origin/main", baseSha: fixture.git.passing },
    command: "true",
    artifacts: [],
    timeoutSeconds: 60,
  });
  await expect(startJob(fixture.api, record)).rejects.toThrow(/source_resolution_failed/);
}, 300_000);
