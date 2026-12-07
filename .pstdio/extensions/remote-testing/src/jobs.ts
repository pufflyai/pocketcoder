import { randomUUID } from "node:crypto";
import { digestOf } from "@pstdio/pocketcoder-contracts";
import { type Api, PocketCoderError } from "./connection";
import type { RunSource } from "./source";

export interface RunRequest {
  template: { name: string; version: string };
  repository: string;
  source: RunSource;
  command: string;
  artifacts: string[];
  timeoutSeconds: number;
}

// Saved before any remote call that might outlive the caller, so `runs show` and
// `runs cancel` can find the job again from another process.
export interface RunRecord extends RunRequest {
  runId: string;
  workspaceId?: string;
  requestId: string;
  incarnationId?: string;
  startedAt: string;
}

export interface Workspace {
  id: string;
  state: string;
  reason_code: string | null;
  deadline_at: string;
  source: { resolved_commit: string | null } | null;
  failure: { log_tail?: string } | null;
}

// A workspace in any other state before it is ready will never run the job.
const STARTING = ["queued", "provisioning", "connected"];
const workspacePath = (id: string) => `/v1/workspaces/${encodeURIComponent(id)}`;

type PlacedRun = RunRecord & { workspaceId: string };
export type StartedRun = PlacedRun & { incarnationId: string };
type SaveRun = (record: RunRecord) => Promise<void>;

export class JobStartRejected extends Error {}

const externalId = (record: RunRecord) => `remote-testing-${record.runId}`;

export function createRun(request: RunRequest): RunRecord {
  return { ...request, runId: randomUUID(), requestId: randomUUID(), startedAt: new Date().toISOString() };
}

// The saved identity makes this safe to repeat after a lost response.
async function placeRun(api: Api, record: RunRecord, save: SaveRun): Promise<PlacedRun> {
  if (record.workspaceId) return { ...record, workspaceId: record.workspaceId };
  const id = externalId(record);
  const workspace = await api.json<Workspace>(
    "POST",
    "/v1/workspaces",
    {
      external_id: id,
      template: record.template,
      source: { kind: "git", repository: record.repository, revision: record.source.revision },
      metadata: { purpose: "remote-testing", run_id: record.runId },
    },
    { "Idempotency-Key": id },
  );
  const placed = { ...record, workspaceId: workspace.id };
  await save(placed);
  return placed;
}

export const readWorkspace = (api: Api, id: string) => api.json<Workspace>("GET", workspacePath(id));

async function waitUntilReady(api: Api, record: PlacedRun, signal?: AbortSignal) {
  while (true) {
    signal?.throwIfAborted();
    const workspace = await readWorkspace(api, record.workspaceId);
    if (workspace.state === "ready") return workspace;
    if (!STARTING.includes(workspace.state))
      throw new JobStartRejected(
        `The test workspace is ${workspace.state}${workspace.reason_code ? ` (${workspace.reason_code})` : ""} before the job started. ${workspace.failure?.log_tail ?? ""}`.trim(),
      );
    await Bun.sleep(2000);
  }
}

// Starts the job once the checkout is ready. The acceptance pins the exact template, adapter
// and input, so a retried request can never run something else.
export async function startJob(api: Api, intent: RunRecord, save: SaveRun, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const record = await placeRun(api, intent, save);
  if (record.incarnationId) {
    const started = { ...record, incarnationId: record.incarnationId };
    if (await lookupExecution(api, started)) return started;
  }
  const workspace = await waitUntilReady(api, record, signal);
  const resolved = workspace.source?.resolved_commit;
  if (resolved !== record.source.revision)
    throw new JobStartRejected(`The workspace checked out ${resolved}, not the requested ${record.source.revision}.`);
  if (Date.now() + record.timeoutSeconds * 1000 > Date.parse(workspace.deadline_at))
    throw new JobStartRejected(`The run timeout ends after the workspace deadline (${workspace.deadline_at}).`);
  const runtime = await api.json<{
    incarnationId: string;
    callerPrincipalId: string;
    template: { digest: string };
    producer: { adapters: Record<string, { digest: string }> };
  }>("GET", `${workspacePath(record.workspaceId)}/execution-runtime`);
  if (record.incarnationId && record.incarnationId !== runtime.incarnationId)
    throw new Error("The test workspace changed runtimes before its original job could be confirmed.");
  const started = { ...record, incarnationId: runtime.incarnationId };
  await save(started);
  signal?.throwIfAborted();
  const execution = processRef(record, runtime.incarnationId);
  const inputs = { workspaceId: record.workspaceId, incarnationId: runtime.incarnationId, objects: [] };
  const facts = {
    execution,
    callerPrincipalId: runtime.callerPrincipalId,
    templateDigest: runtime.template.digest,
    adapterDigest: runtime.producer.adapters.main?.digest,
    operation: "run",
    input: {
      command: record.command,
      revision: record.source.revision,
      baseRef: record.source.baseRef,
      baseSha: record.source.baseSha,
      artifacts: record.artifacts,
      timeoutSeconds: record.timeoutSeconds,
    },
    inputs: { ...inputs, digest: digestOf(inputs) },
    bindingSetDigest: digestOf([]),
  };
  try {
    await api.json("POST", `${workspacePath(record.workspaceId)}/executions`, {
      acceptance: { ...facts, fingerprint: digestOf(facts) },
    });
  } catch (error) {
    if (await lookupExecution(api, started)) return started;
    if (error instanceof PocketCoderError && [400, 401, 403, 404, 409, 422].includes(error.status))
      throw new JobStartRejected(error.message, { cause: error });
    throw error;
  }
  return started;
}

function processRef(record: PlacedRun, incarnationId: string) {
  return { workspaceId: record.workspaceId, incarnationId, owner: "process" as const, requestId: record.requestId };
}

export interface ExecutionRecord {
  phase: string;
  settledAt?: string | null;
  cancel: unknown;
  outcome: unknown;
  collection?: {
    completeness: string;
    errors: string[];
    objects: { objectId: string; name: string; sizeBytes: number; digest: string }[];
  };
}

export const readExecution = (api: Api, record: StartedRun) =>
  api.json<ExecutionRecord>(
    "GET",
    `${workspacePath(record.workspaceId)}/executions/${record.requestId}?owner=process&incarnationId=${encodeURIComponent(record.incarnationId)}`,
  );

async function lookupExecution(api: Api, record: StartedRun) {
  try {
    return await readExecution(api, record);
  } catch (error) {
    if (error instanceof PocketCoderError && error.status === 404) return null;
    throw error;
  }
}

// A cancel can recover a workspace with a lost creation response without creating new work.
export async function cancelRun(api: Api, record: RunRecord) {
  const workspaceId = record.workspaceId ?? (await findWorkspace(api, record));
  if (!workspaceId) return { state: "pending" as const };
  const placed = { ...record, workspaceId };
  const started = record.incarnationId ? { ...placed, incarnationId: record.incarnationId } : null;
  if (!started || !(await lookupExecution(api, started))) {
    await api.json("POST", `${workspacePath(workspaceId)}/cancel`);
    // Acceptance can race the first lookup. Preserve the accepted job's result after fencing the workspace.
    if (!started || !(await lookupExecution(api, started))) return { state: "workspace" as const, workspaceId };
  }
  await api.json("POST", `${workspacePath(workspaceId)}/executions/${record.requestId}/cancel`, {
    execution: processRef(started, started.incarnationId),
    cancelId: record.requestId,
    scope: "operation",
  });
  return { state: "execution" as const, run: started };
}

async function findWorkspace(api: Api, record: RunRecord) {
  const query = new URLSearchParams({ external_id: externalId(record), limit: "1" });
  const page = await api.json<{ items: Workspace[] }>("GET", `/v1/workspaces?${query}`);
  return page.items[0]?.id;
}
