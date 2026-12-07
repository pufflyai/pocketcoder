import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type RunResult, type SaveFile, waitForResult } from "./collect";
import type { Api } from "./connection";
import { startRemoteTestsController } from "./controller-fixture";
import { cancelRun, createRun, type RunRecord, readExecution, readWorkspace, startJob } from "./jobs";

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
  const record = createRun({
    template: fixture.template,
    repository: "app",
    source: { revision, baseRef: "origin/main", baseSha: fixture.git.passing },
    command,
    artifacts: ["reports"],
    timeoutSeconds,
  });
  return startJob(fixture.api, record, async () => {});
}
// Without a wait limit, a result is always a finished run.
const finished = (result: RunResult) => {
  if (!("artifacts" in result)) throw new Error(`Run ${result.runId} is still running.`);
  return result;
};
const job = "mkdir -p reports && echo report > reports/result.txt && sh test.sh";

test("a job's exit code, log and named artifact can be collected again later", async () => {
  const [passing, failing] = await Promise.all([
    start(fixture.git.passing, job),
    start(fixture.git.failing, `${job} && echo unreachable`),
  ]);
  const [passed, failed] = await Promise.all([
    waitForResult(fixture.api, passing, saver("first")).then(finished),
    waitForResult(fixture.api, failing, saver("first")).then(finished),
  ]);
  expect(passed).toMatchObject({ status: "passed", exitCode: 0, mergeBase: fixture.git.passing });
  expect(failed).toMatchObject({ status: "failed", exitCode: 4, artifactsCompleteness: "complete" });
  expect(failed.tail).toContain("tests failed");
  expect(failed.tail).not.toContain("unreachable");
  const names = failed.artifacts.map((artifact) => artifact.name).sort();
  expect(names).toEqual(["outputs/job.log", "outputs/remote-test.json", "outputs/reports/result.txt"]);

  // A client that reconnects later gets the same failure, log and artifacts.
  const again = finished(await waitForResult(fixture.api, failing, saver("again")));
  expect(again).toMatchObject({ status: "failed", exitCode: 4, logDigest: failed.logDigest });
  expect(again.artifacts.map(({ name, digest }) => ({ name, digest }))).toEqual(
    failed.artifacts.map(({ name, digest }) => ({ name, digest })),
  );

  const delayedPublication: Api = {
    ...fixture.api,
    async json<T>(...args: Parameters<Api["json"]>) {
      const response = await fixture.api.json<T>(...args);
      if (args[0] !== "GET" || !args[1].includes(`/executions/${failing.requestId}`)) return response;
      return { ...response, collection: undefined, settledAt: new Date(Date.now() - 11 * 60_000).toISOString() };
    },
  };
  const missing = finished(await waitForResult(delayedPublication, failing, saver("no-publication"), { waitMs: 0 }));
  expect(missing).toMatchObject({ status: "failed", exitCode: 4, artifactsCompleteness: "missing" });
}, 300_000);

test("a canceled job and a job past its time limit report so, with their artifacts", async () => {
  const marker = "report ready for collection";
  const runningJob = `${job} && echo '${marker}' && sleep 600`;
  const [canceled, slow] = await Promise.all([
    start(fixture.git.passing, runningJob),
    start(fixture.git.passing, runningJob, 5),
  ]);
  // The execution can be running before its command writes the artifact.
  while (true) {
    const result = await waitForResult(fixture.api, canceled, saver("cancel"), { waitMs: 1 });
    expect(result.status).toBe("running");
    if (result.tail.includes(marker)) break;
    await Bun.sleep(500);
  }
  await cancelRun(fixture.api, canceled);
  await cancelRun(fixture.api, canceled);
  const [stopped, timedOut] = await Promise.all([
    waitForResult(fixture.api, canceled, saver("cancel")).then(finished),
    waitForResult(fixture.api, slow, saver("timeout")).then(finished),
  ]);
  expect(stopped.status).toBe("canceled");
  expect(timedOut).toMatchObject({ status: "timed_out", exitCode: 124 });
  for (const result of [stopped, timedOut]) {
    expect(result.tail).toContain(marker);
    expect(result.artifacts.map((artifact) => artifact.name)).toContain("outputs/reports/result.txt");
  }
}, 300_000);

test("a wait that ends before the job does reports the run as still running, with its log so far", async () => {
  const slow = await start(fixture.git.passing, "echo started && sleep 600");
  while ((await readExecution(fixture.api, slow)).phase !== "running") await Bun.sleep(500);
  const early = await waitForResult(fixture.api, slow, saver("early"), { waitMs: 5000 });
  expect(early).toMatchObject({ runId: slow.runId, status: "running" });
  expect(early.tail).toContain("started");
  await cancelRun(fixture.api, slow);
}, 300_000);

test("a revision the repository does not have fails before any job starts", async () => {
  const record = createRun({
    template: fixture.template,
    repository: "app",
    source: { revision: "0".repeat(40), baseRef: "origin/main", baseSha: fixture.git.passing },
    command: "true",
    artifacts: [],
    timeoutSeconds: 60,
  });
  let saved: RunRecord = record;
  await expect(
    startJob(fixture.api, record, async (updated) => {
      saved = updated;
    }),
  ).rejects.toThrow(/source_resolution_failed/);
  // Cleanup deletes the partial checkout too, though the workload user owns it.
  if (!saved.workspaceId) throw new Error("Workspace creation was not saved.");
  let workspace = await readWorkspace(fixture.api, saved.workspaceId);
  while (workspace.state === "terminating") {
    await Bun.sleep(500);
    workspace = await readWorkspace(fixture.api, saved.workspaceId);
  }
  expect({ state: workspace.state, reason: workspace.reason_code }).toEqual({
    state: "failed",
    reason: "source_resolution_failed",
  });
}, 300_000);

test("lost create and start replies can be recovered using the saved run", async () => {
  const intent = createRun({
    template: fixture.template,
    repository: "app",
    source: { revision: fixture.git.passing, baseRef: "origin/main", baseSha: fixture.git.passing },
    command: "echo recovered",
    artifacts: [],
    timeoutSeconds: 60,
  });
  let saved = intent;
  const save = async (record: RunRecord) => {
    saved = record;
  };
  let workspacePosts = 0;
  let executionPosts = 0;
  const api: Api = {
    ...fixture.api,
    async json<T>(...args: Parameters<Api["json"]>) {
      const response = await fixture.api.json<T>(...args);
      if (args[0] === "POST" && args[1] === "/v1/workspaces" && ++workspacePosts === 1)
        throw new Error("Lost the workspace creation reply");
      if (args[0] === "POST" && args[1].endsWith("/executions") && ++executionPosts === 1) {
        expect(saved.workspaceId).toBeDefined();
        expect(saved.incarnationId).toBeDefined();
        throw new Error("Lost the execution submission reply");
      }
      return response;
    },
  };
  await expect(startJob(api, saved, save)).rejects.toThrow("Lost the workspace creation reply");
  const started = await startJob(api, saved, save);
  expect(await startJob(api, saved, save)).toEqual(started);
  const query = new URLSearchParams({ external_id: `remote-testing-${saved.runId}` });
  const workspaces = await api.json<{ items: { id: string }[] }>("GET", `/v1/workspaces?${query}`);
  expect(workspaces.items.map(({ id }) => id)).toEqual([started.workspaceId]);
  expect({ workspacePosts, executionPosts }).toEqual({ workspacePosts: 2, executionPosts: 1 });
  const result = finished(await waitForResult(api, started, saver("recovered")));
  expect(result).toMatchObject({ status: "passed", exitCode: 0 });
  expect(result.tail).toContain("recovered");
}, 300_000);

test("reports survive a detached writer and a command that needs a forced deadline stop", async () => {
  async function spaced(command: string, timeoutSeconds: number) {
    const record = createRun({
      template: fixture.template,
      repository: "app",
      source: { revision: fixture.git.passing, baseRef: "origin/main", baseSha: fixture.git.passing },
      command: `mkdir -p 'test results'; echo output > 'test results/report.txt'; ${command}`,
      artifacts: ["test results/*.txt"],
      timeoutSeconds,
    });
    return startJob(fixture.api, record, async () => {});
  }
  const [normal, timed] = await Promise.all([
    spaced(
      'export LANG=C.UTF-8; test "$(locale charmap)" = UTF-8 && ! env -u GIT_CEILING_DIRECTORIES git -C "$TMPDIR" rev-parse --git-dir >/dev/null 2>&1 && { setsid sleep 300 & true; }',
      30,
    ),
    spaced("trap '' TERM; sleep 300", 5),
  ]);
  const [passed, timedOut] = await Promise.all([
    waitForResult(fixture.api, normal, saver("detached")).then(finished),
    waitForResult(fixture.api, timed, saver("force-stop")).then(finished),
  ]);
  expect(passed).toMatchObject({ status: "passed", exitCode: 0 });
  expect(timedOut).toMatchObject({ status: "timed_out", exitCode: 137 });
  for (const result of [passed, timedOut]) {
    expect(result.artifacts.map(({ name }) => name)).toContain("outputs/test results/report.txt");
  }
}, 300_000);

test("a cancel requested before the controller receives creation can stop the recovered workspace", async () => {
  const intent = createRun({
    template: fixture.template,
    repository: "app",
    source: { revision: fixture.git.passing, baseRef: "origin/main", baseSha: fixture.git.passing },
    command: "exit 78",
    artifacts: [],
    timeoutSeconds: 60,
  });
  const creating = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const api: Api = {
    ...fixture.api,
    async json<T>(...args: Parameters<Api["json"]>) {
      if (args[0] !== "POST" || args[1] !== "/v1/workspaces") return fixture.api.json<T>(...args);
      creating.resolve();
      await release.promise;
      await fixture.api.json(...args);
      throw new Error("Lost the workspace creation reply");
    },
  };
  const startup = startJob(api, intent, async () => {});
  await creating.promise;
  try {
    expect(await cancelRun(fixture.api, intent)).toEqual({ state: "pending" });
  } finally {
    release.resolve();
    // Bun waits within the assertion, so release the blocked response first.
    await expect(startup).rejects.toThrow("Lost the workspace creation reply");
  }
  const canceled = await cancelRun(fixture.api, intent);
  expect(canceled.state).toBe("workspace");
  if (canceled.state === "workspace") {
    const workspace = await readWorkspace(fixture.api, canceled.workspaceId);
    expect(["terminating", "canceled"]).toContain(workspace.state);
  }
}, 300_000);
