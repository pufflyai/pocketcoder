// Starts one finite process run in a workspace through the executions API, as a CI client does,
// and reads back its outcome and a named output.
import { randomUUID } from "node:crypto";
import {
  digestOf,
  ExecutionRecordSchema,
  ExecutionRuntimeSchema,
  FiniteProcessFactSchema,
  WorkloadExportReferenceSchema,
} from "@pstdio/pocketcoder-contracts";

export function executionClient(baseUrl: string, key: string) {
  async function request(path: string, method = "GET", body?: unknown) {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        "idempotency-key": randomUUID(),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
    return response.json();
  }

  // The acceptance pins the exact template, adapter and input, so a retry cannot run something else.
  async function start(workspaceId: string, input: Record<string, unknown>) {
    const runtime = ExecutionRuntimeSchema.parse(await request(`/v1/workspaces/${workspaceId}/execution-runtime`));
    const inputs = { workspaceId, incarnationId: runtime.incarnationId, objects: [] };
    const execution = {
      workspaceId,
      incarnationId: runtime.incarnationId,
      owner: "process" as const,
      requestId: randomUUID(),
    };
    const facts = {
      execution,
      callerPrincipalId: runtime.callerPrincipalId,
      templateDigest: runtime.template.digest,
      adapterDigest: runtime.producer.adapters.main?.digest,
      operation: "run",
      input,
      inputs: { ...inputs, digest: digestOf(inputs) },
      bindingSetDigest: digestOf([]),
    };
    await request(`/v1/workspaces/${workspaceId}/executions`, "POST", {
      acceptance: { ...facts, fingerprint: digestOf(facts) },
    });
    const path = `/v1/workspaces/${workspaceId}/executions/${execution.requestId}?owner=process&incarnationId=${encodeURIComponent(runtime.incarnationId)}`;
    return { execution, record: async () => ExecutionRecordSchema.parse(await request(path)) };
  }

  // The exit code and one named output of a settled run. The controller publishes outputs after
  // it has copied them out of the VM and removed the VM.
  async function result(workspaceId: string, record: Awaited<ReturnType<typeof start>>["record"], name: string) {
    const deadline = Date.now() + 120_000;
    while (!(await record()).collection && Date.now() < deadline) await Bun.sleep(1000);
    const settled = await record();
    const collection = WorkloadExportReferenceSchema.parse(settled.collection);
    const object = collection.objects.find((candidate) => candidate.name === name);
    const artifact = object
      ? await fetch(`${baseUrl}/v1/workspaces/${workspaceId}/exports/${object.objectId}/content`, {
          headers: { authorization: `Bearer ${key}` },
        }).then((response) => response.text())
      : null;
    return {
      phase: settled.phase,
      exitCode: FiniteProcessFactSchema.safeParse(settled.outcome).data?.exitCode ?? null,
      completeness: collection.completeness,
      artifact,
    };
  }

  return { request, start, result };
}
