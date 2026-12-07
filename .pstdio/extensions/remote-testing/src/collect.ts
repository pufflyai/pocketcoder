import { createHash } from "node:crypto";
import type { Api } from "./connection";
import { type ExecutionRecord, readExecution, readWorkspace, type StartedRun } from "./jobs";
import { runStatus } from "./outcome";

// Where a run's log and artifacts are kept on this machine. Returns the saved file's path.
export type SaveFile = (path: string, value: string | Uint8Array) => Promise<string>;

const SETTLED = ["terminal", "canceled", "unknown", "lost"];
// The controller publishes a job's outputs once it has copied them out of the stopped job.
// A job that never published them is reported without artifacts after this long.
const PUBLICATION_MS = 10 * 60_000;
const REPORT = "outputs/remote-test.json";

const sha256 = (value: string | Uint8Array) => `sha256:${createHash("sha256").update(value).digest("hex")}`;

// The controller's log cursor is the last sequence number read.
const logCursor = (seq: number) => Buffer.from(JSON.stringify({ scope: "logs", value: seq })).toString("base64url");

async function readLogs(api: Api, workspaceId: string, afterSeq: number) {
  let text = "";
  let seq = afterSeq;
  while (true) {
    const query = seq ? `&cursor=${logCursor(seq)}` : "";
    const page = await api.json<{ items: { seq: number; content: string }[]; next_cursor: string | null }>(
      "GET",
      `/v1/workspaces/${workspaceId}/logs?limit=1000${query}`,
    );
    for (const item of page.items) text += item.content;
    seq = page.items.at(-1)?.seq ?? seq;
    if (!page.next_cursor) return { text, seq };
  }
}

// Follows a started job until the controller has settled it and published its outputs. The
// log is saved as it arrives, so a caller can read it while the tests run. After `waitMs` it
// returns the run as still running, because the host ends a CLI command after a few minutes.
export async function waitForResult(
  api: Api,
  record: StartedRun,
  save: SaveFile,
  { signal, waitMs = Number.POSITIVE_INFINITY }: { signal?: AbortSignal; waitMs?: number } = {},
) {
  const until = Date.now() + waitMs;
  let log = "";
  let seq = 0;
  let settledAt = 0;
  while (true) {
    const next = await readLogs(api, record.workspaceId, seq);
    seq = next.seq;
    log += next.text;
    if (next.text) await save(`runs/${record.runId}/job.log`, log);
    const execution = await readExecution(api, record);
    if (SETTLED.includes(execution.phase)) settledAt ||= Date.parse(execution.settledAt ?? "") || Date.now();
    // The result does not wait for the workspace to finish tearing down; its state is reported.
    if (settledAt && (execution.collection || Date.now() - settledAt >= PUBLICATION_MS)) {
      log += (await readLogs(api, record.workspaceId, seq)).text;
      const workspace = await readWorkspace(api, record.workspaceId);
      return summarize(api, record, execution, workspace, log, save);
    }
    if (Date.now() > until) return running(record, log, await save(`runs/${record.runId}/job.log`, log));
    signal?.throwIfAborted();
    await Bun.sleep(3000);
  }
}

const tail = (log: string) => log.split("\n").slice(-60).join("\n");

function running(record: StartedRun, log: string, logPath: string) {
  return { runId: record.runId, workspaceId: record.workspaceId, status: "running" as const, logPath, tail: tail(log) };
}

async function summarize(
  api: Api,
  record: StartedRun,
  execution: ExecutionRecord,
  workspace: Awaited<ReturnType<typeof readWorkspace>>,
  log: string,
  save: SaveFile,
) {
  const logPath = await save(`runs/${record.runId}/job.log`, log);
  const artifacts = [];
  let report: { head?: string; mergeBase?: string; timedOut?: boolean } = {};
  for (const object of execution.collection?.objects ?? []) {
    const bytes = await api.bytes(`/v1/workspaces/${record.workspaceId}/exports/${object.objectId}/content`);
    if (sha256(bytes) !== object.digest) throw new Error(`Artifact ${object.name} does not match its digest.`);
    if (object.name === REPORT) report = JSON.parse(new TextDecoder().decode(bytes));
    const path = await save(`runs/${record.runId}/${object.name}`, bytes);
    artifacts.push({ name: object.name, sizeBytes: object.sizeBytes, digest: object.digest, path });
  }
  const fact = execution.outcome as { exitCode?: number | null; signal?: string | null } | null;
  return {
    runId: record.runId,
    workspaceId: record.workspaceId,
    status: runStatus(execution, workspace, report.timedOut),
    exitCode: fact?.exitCode ?? null,
    signal: fact?.signal ?? null,
    revision: record.source.revision,
    baseRef: record.source.baseRef,
    baseSha: record.source.baseSha,
    mergeBase: report.mergeBase ?? null,
    workspaceState: workspace.state,
    logPath,
    logDigest: sha256(log),
    tail: tail(log),
    artifacts,
    artifactsCompleteness: execution.collection?.completeness ?? "missing",
    artifactErrors: execution.collection?.errors ?? [],
  };
}

export type RunSummary = Awaited<ReturnType<typeof summarize>>;
export type RunResult = Awaited<ReturnType<typeof waitForResult>>;
