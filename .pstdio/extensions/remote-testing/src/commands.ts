import { join } from "node:path";
import { type CommandContext, defineCommand, type ExtensionContextBase, params } from "@pstdio/sdk/extensions";
import { type RunSummary, type SaveFile, waitForResult } from "./collect";
import { connectionApi } from "./connection";
import { cancelRun, createRun, type RunRecord, startJob } from "./jobs";
import { list, readSettings } from "./settings";
import { resolveSource } from "./source";

type StoredRun = RunRecord & { summary?: RunSummary; error?: string };
const key = (runId: string) => `run:${runId}`;
// The host ends a CLI command after about six minutes, so a command returns a run that is still
// going before then. `runs show` picks it up again.
const WAIT_MS = 5 * 60_000;

function configured(ctx: ExtensionContextBase, values: Record<string, unknown>) {
  const { settings, problems } = readSettings(values);
  if (problems.length) throw new Error(`Remote testing is not configured. ${problems.join(" ")}`);
  return { settings, api: connectionApi(ctx.connections) };
}

async function projectRoot(ctx: ExtensionContextBase) {
  const root = (await ctx.workspaces.getDefault())?.rootPath;
  if (!root) throw new Error("Pass --path with the repository folder to test.");
  return root;
}

// Logs and artifacts live in this extension's project storage; the result names their paths.
function saver(ctx: ExtensionContextBase): SaveFile {
  return async (path, value) => {
    const files = ctx.extensionFiles;
    if (!files) throw new Error("This project has no folder for run logs.");
    if (typeof value === "string") await files.writeText(path, value);
    else await files.writeBytes(path, value);
    return join(await projectRoot(ctx), ".pstdio/extension-storage", ctx.extensionId, path);
  };
}

async function readRun(ctx: CommandContext, runId?: string) {
  if (!runId) throw new Error("Pass --run-id <id>. List runs with: pst pocketcoder.remote-testing runs list");
  const record = await ctx.storage.get<StoredRun>(key(runId));
  if (!record) throw new Error(`Unknown run ${runId}. List runs with: pst pocketcoder.remote-testing runs list`);
  return record;
}

async function collect(ctx: CommandContext, record: StoredRun) {
  if (!record.incarnationId) throw new Error(`Run ${record.runId} never started: ${record.error ?? "no job"}`);
  const { api } = configured(ctx, await ctx.settings.all());
  const result = await waitForResult(api, { ...record, incarnationId: record.incarnationId }, saver(ctx), {
    signal: ctx.signal,
    waitMs: WAIT_MS,
  });
  if (result.status !== "running") await ctx.storage.set(key(record.runId), { ...record, summary: result });
  return result;
}

export const status = defineCommand({
  id: "status",
  title: "Check remote testing",
  cli: { description: "Check that remote testing is configured and its template is published." },
  async run(ctx) {
    try {
      const { settings, api } = configured(ctx, await ctx.settings.all());
      const template = await api.json<{ versions: { version: string }[] }>(
        "GET",
        `/v1/templates/${encodeURIComponent(settings.template.name)}`,
      );
      if (!template.versions.some(({ version }) => version === settings.template.version))
        throw new Error(`Template ${settings.template.name}@${settings.template.version} is not published.`);
      return {
        available: true,
        template: `${settings.template.name}@${settings.template.version}`,
        repository: settings.repository,
        baseRef: settings.baseRef,
        testCommand: settings.testCommand,
      };
    } catch (error) {
      return { available: false, problems: [error instanceof Error ? error.message : String(error)] };
    }
  },
});

export const run = defineCommand({
  id: "run",
  title: "Run tests remotely",
  cli: { description: "Run the test command on a pushed commit in an isolated workspace and collect the result." },
  mutating: true,
  params: {
    path: params.text({ label: "Repository folder (default: this project)" }),
    ref: params.text({ label: "Commit or ref to test (default: HEAD of a clean working tree)" }),
    command: params.text({ label: "Command (default: the configured test command)" }),
    base: params.text({ label: "Base ref (default: the configured base ref)" }),
    artifacts: params.text({ label: "Artifact paths, separated by commas (default: the configured artifacts)" }),
    timeoutMinutes: params.number({ label: "Timeout in minutes" }),
    wait: params.boolean({ label: "Wait for the result", default: true }),
  },
  async run(ctx, input) {
    const { settings, api } = configured(ctx, await ctx.settings.all());
    const root = input.path || (await projectRoot(ctx));
    const git = async (args: string[]) =>
      (await ctx.process.runOrThrow({ command: ["git", "-C", root, ...args], timeoutMs: 60_000 })).stdout.trim();
    const source = await resolveSource(git, { ref: input.ref || undefined, baseRef: input.base || settings.baseRef });
    const record: StoredRun = await createRun(api, {
      template: settings.template,
      repository: settings.repository,
      source,
      command: input.command || settings.testCommand,
      artifacts: input.artifacts ? list(input.artifacts) : settings.artifacts,
      timeoutSeconds: Math.round((input.timeoutMinutes ?? settings.timeoutMinutes) * 60),
    });
    await ctx.storage.set(key(record.runId), record);
    let started: StoredRun;
    try {
      started = await startJob(api, record, ctx.signal);
    } catch (error) {
      // The workspace never ran the job; stop it so it does not wait for its deadline.
      await cancelRun(api, record).catch(() => {});
      await ctx.storage.set(key(record.runId), { ...record, error: String(error) });
      throw error;
    }
    await ctx.storage.set(key(record.runId), started);
    if (input.wait === false) return { runId: record.runId, workspaceId: record.workspaceId, status: "running" };
    return collect(ctx, started);
  },
});

export const showRun = defineCommand({
  id: "runs.show",
  title: "Show a remote test run",
  cli: { description: "Wait for a run and print its result. With --refresh, collect it again from the controller." },
  params: {
    runId: params.text({ label: "Run ID" }),
    refresh: params.boolean({ label: "Collect again from the controller", default: false }),
  },
  async run(ctx, input) {
    const record = await readRun(ctx, input.runId);
    if (record.summary && !input.refresh) return record.summary;
    return collect(ctx, record);
  },
});

export const listRuns = defineCommand({
  id: "runs.list",
  title: "List remote test runs",
  cli: { description: "List the runs started from this project." },
  async run(ctx) {
    const records = await ctx.storage.records.list();
    return records
      .filter((entry) => entry.exists && !entry.deleted)
      .map((entry) => entry.value as unknown as StoredRun)
      .filter((record) => typeof record?.runId === "string" && typeof record.startedAt === "string")
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .map((record) => ({
        runId: record.runId,
        workspaceId: record.workspaceId,
        revision: record.source.revision,
        command: record.command,
        startedAt: record.startedAt,
        status: record.summary?.status ?? (record.error ? "error" : "running"),
      }));
  },
});

export const cancel = defineCommand({
  id: "runs.cancel",
  title: "Cancel a remote test run",
  cli: { description: "Cancel a run. Its artifacts are still kept; collect them with runs show." },
  mutating: true,
  params: { runId: params.text({ label: "Run ID" }) },
  async run(ctx, input) {
    const record = await readRun(ctx, input.runId);
    await cancelRun(configured(ctx, await ctx.settings.all()).api, record);
    return { runId: record.runId, canceled: true };
  },
});
