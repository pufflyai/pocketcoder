import { randomUUID } from "node:crypto";
import { digestOf } from "@pstdio/pocketcoder-contracts";
import type { Api } from "./connection";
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
  workspaceId: string;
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

// One workspace per run: the template checks out the pinned commit before the job can start.
export async function createRun(api: Api, request: RunRequest): Promise<RunRecord> {
  const runId = randomUUID();
  const workspace = await api.json<Workspace>(
    "POST",
    "/v1/workspaces",
    {
      external_id: `remote-testing-${runId}`,
      template: request.template,
      source: { kind: "git", repository: request.repository, revision: request.source.revision },
      metadata: { purpose: "remote-testing", run_id: runId },
    },
    { "Idempotency-Key": `remote-testing-${runId}` },
  );
  return { ...request, runId, workspaceId: workspace.id, requestId: randomUUID(), startedAt: new Date().toISOString() };
}

export const readWorkspace = (api: Api, id: string) => api.json<Workspace>("GET", workspacePath(id));

async function waitUntilReady(api: Api, record: RunRecord, signal?: AbortSignal) {
  while (true) {
    signal?.throwIfAborted();
    const workspace = await readWorkspace(api, record.workspaceId);
    if (workspace.state === "ready") return workspace;
    if (!STARTING.includes(workspace.state))
      throw new Error(
        `The test workspace is ${workspace.state}${workspace.reason_code ? ` (${workspace.reason_code})` : ""} before the job started. ${workspace.failure?.log_tail ?? ""}`.trim(),
      );
    await Bun.sleep(2000);
  }
}

// Starts the job once the checkout is ready. The acceptance pins the exact template, adapter
// and input, so a retried request can never run something else.
export async function startJob(api: Api, record: RunRecord, signal?: AbortSignal) {
  const workspace = await waitUntilReady(api, record, signal);
  const resolved = workspace.source?.resolved_commit;
  if (resolved !== record.source.revision)
    throw new Error(`The workspace checked out ${resolved}, not the requested ${record.source.revision}.`);
  if (Date.now() + record.timeoutSeconds * 1000 > Date.parse(workspace.deadline_at))
    throw new Error(`The run timeout ends after the workspace deadline (${workspace.deadline_at}).`);
  const runtime = await api.json<{
    incarnationId: string;
    callerPrincipalId: string;
    template: { digest: string };
    producer: { adapters: Record<string, { digest: string }> };
  }>("GET", `${workspacePath(record.workspaceId)}/execution-runtime`);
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
  await api.json("POST", `${workspacePath(record.workspaceId)}/executions`, {
    acceptance: { ...facts, fingerprint: digestOf(facts) },
  });
  return { ...record, incarnationId: runtime.incarnationId };
}

function processRef(record: RunRecord, incarnationId: string) {
  return { workspaceId: record.workspaceId, incarnationId, owner: "process" as const, requestId: record.requestId };
}

export interface ExecutionRecord {
  phase: string;
  cancel: unknown;
  outcome: unknown;
  collection?: {
    completeness: string;
    errors: string[];
    objects: { objectId: string; name: string; sizeBytes: number; digest: string }[];
  };
}

export const readExecution = (api: Api, record: RunRecord & { incarnationId: string }) =>
  api.json<ExecutionRecord>(
    "GET",
    `${workspacePath(record.workspaceId)}/executions/${record.requestId}?owner=process&incarnationId=${encodeURIComponent(record.incarnationId)}`,
  );

// Before the job starts, only the workspace can be stopped. Afterwards the job is canceled,
// so its runner still saves its artifacts before the workspace ends.
export async function cancelRun(api: Api, record: RunRecord) {
  if (!record.incarnationId) {
    await api.json("POST", `${workspacePath(record.workspaceId)}/cancel`);
    return;
  }
  await api.json("POST", `${workspacePath(record.workspaceId)}/executions/${record.requestId}/cancel`, {
    execution: processRef(record, record.incarnationId),
    cancelId: randomUUID(),
    scope: "operation",
  });
}
