import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { type CommandContext, defineCommand, type ExtensionContextBase, params } from "@pstdio/sdk/extensions";
import { type RunSummary, type SaveFile, waitForResult } from "./collect";
import { type Api, connectionApi } from "./connection";
import { cancelRun, createRun, JobStartRejected, type RunRecord, type StartedRun, startJob } from "./jobs";
import { list, readSettings } from "./settings";
import { resolveSource } from "./source";

type StoredRun = RunRecord & { summary?: RunSummary; error?: string; startRejected?: boolean };
type CancelIntent = { runId: string; cancelRequested: true; canceledWorkspaceId?: string };
const key = (runId: string) => `run:${runId}`;
const cancelKey = (runId: string) => `cancel:${runId}`;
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

async function cancelAndSave(ctx: CommandContext, api: Api, runId: string) {
  const record = await readRun(ctx, runId);
  const canceled = await cancelRun(api, record);
  if (canceled.state === "workspace") {
    await ctx.storage.set(cancelKey(record.runId), {
      runId: record.runId,
      cancelRequested: true,
      canceledWorkspaceId: canceled.workspaceId,
    });
  }
  return canceled;
}

async function updateRun(
  ctx: CommandContext,
  runId: string,
  patch: { set?: Record<string, string | boolean>; unset?: string[] },
) {
  const records = ctx.storage.records;
  const saved = await records.commit({
    operationId: randomUUID(),
    edits: [{ recordId: records.id(key(runId)), ...patch }],
  });
  if (saved.state === "refused" || saved.state === "needs-attention")
    throw new Error(`Could not save run ${runId}. ${saved.reason ?? saved.state}`);
}

async function launch(ctx: CommandContext, api: Api, stored: StoredRun) {
  const { error: _error, ...intent } = stored;
  let current = intent;
  try {
    const started = await startJob(
      api,
      intent,
      async (record) => {
        current = record;
        const set: Record<string, string> = { "/workspaceId": record.workspaceId };
        if (record.incarnationId) set["/incarnationId"] = record.incarnationId;
        await updateRun(ctx, record.runId, { set });
        if (await ctx.storage.get(cancelKey(record.runId))) {
          await cancelAndSave(ctx, api, record.runId);
          throw new Error("The run was canceled before it started.");
        }
      },
      ctx.signal,
    );
    if (stored.error) await updateRun(ctx, started.runId, { unset: ["/error", "/startRejected"] });
    return started;
  } catch (error) {
    const startRejected = error instanceof JobStartRejected;
    await updateRun(ctx, current.runId, { set: { "/error": String(error), "/startRejected": startRejected } });
    if (startRejected) await cancelRun(api, current).catch(() => {});
    throw new Error(`Run ${current.runId}: ${String(error)}`, { cause: error });
  }
}

async function collect(ctx: CommandContext, api: Api, record: StartedRun) {
  const result = await waitForResult(api, record, saver(ctx), {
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
    const record = createRun({
      template: settings.template,
      repository: settings.repository,
      source,
      command: input.command || settings.testCommand,
      artifacts: input.artifacts ? list(input.artifacts) : settings.artifacts,
      timeoutSeconds: Math.round((input.timeoutMinutes ?? settings.timeoutMinutes) * 60),
    });
    await ctx.storage.set(key(record.runId), record);
    const started = await launch(ctx, api, record);
    if (input.wait === false) return { runId: started.runId, workspaceId: started.workspaceId, status: "running" };
    return collect(ctx, api, started);
  },
});

export const showRun = defineCommand({
  id: "runs.show",
  title: "Show a remote test run",
  cli: { description: "Recover an interrupted start or collect its result. With --refresh, collect again." },
  mutating: true,
  params: {
    runId: params.text({ label: "Run ID" }),
    refresh: params.boolean({ label: "Collect again from the controller", default: false }),
  },
  async run(ctx, input) {
    const record = await readRun(ctx, input.runId);
    if (record.summary && !input.refresh) return record.summary;
    const { api } = configured(ctx, await ctx.settings.all());
    if (record.summary && record.workspaceId && record.incarnationId)
      return collect(ctx, api, { ...record, workspaceId: record.workspaceId, incarnationId: record.incarnationId });
    const cancellation = await ctx.storage.get<CancelIntent>(cancelKey(record.runId));
    if (cancellation?.canceledWorkspaceId)
      return { runId: record.runId, workspaceId: cancellation.canceledWorkspaceId, status: "canceled" };
    if (cancellation) {
      const canceled = await cancelAndSave(ctx, api, record.runId);
      if (canceled.state === "execution") return collect(ctx, api, canceled.run);
      if (canceled.state === "workspace")
        return { runId: record.runId, workspaceId: canceled.workspaceId, status: "canceled" };
      return { runId: record.runId, status: "cancel_requested" };
    }
    if (record.startRejected) {
      await cancelRun(api, record);
      return { runId: record.runId, workspaceId: record.workspaceId, status: "error", error: record.error };
    }
    return collect(ctx, api, await launch(ctx, api, record));
  },
});

export const listRuns = defineCommand({
  id: "runs.list",
  title: "List remote test runs",
  cli: { description: "List the runs started from this project." },
  async run(ctx) {
    const records = (await ctx.storage.records.list())
      .filter((entry) => entry.exists && !entry.deleted)
      .map((entry) => entry.value as unknown as StoredRun | CancelIntent);
    const cancellations = new Map(
      records
        .filter((record): record is CancelIntent => typeof record?.runId === "string" && "cancelRequested" in record)
        .map((record) => [record.runId, record]),
    );
    return records
      .filter((record): record is StoredRun => typeof record?.runId === "string" && "startedAt" in record)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .map((record) => {
        const startupStatus = record.error ? "error" : "running";
        const cancellation = cancellations.get(record.runId);
        const cancellationStatus = cancellation?.canceledWorkspaceId ? "canceled" : "cancel_requested";
        return {
          runId: record.runId,
          workspaceId: record.workspaceId ?? cancellation?.canceledWorkspaceId,
          revision: record.source.revision,
          command: record.command,
          startedAt: record.startedAt,
          status: record.summary?.status ?? (cancellation ? cancellationStatus : startupStatus),
        };
      });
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
    const { api } = configured(ctx, await ctx.settings.all());
    const existing = await ctx.storage.get<CancelIntent>(cancelKey(record.runId));
    if (existing?.canceledWorkspaceId) return { runId: record.runId, canceled: true };
    await ctx.storage.set(cancelKey(record.runId), { runId: record.runId, cancelRequested: true });
    const canceled = await cancelAndSave(ctx, api, record.runId);
    return { runId: record.runId, canceled: canceled.state !== "pending" };
  },
});
