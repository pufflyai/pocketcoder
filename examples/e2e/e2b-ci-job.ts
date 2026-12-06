// Live check: CI jobs as finite processes in E2B VMs. A passing job, a failing job, a job that
// runs past its deadline and a canceled job each report their real outcome. Each job's named
// artifact stays readable after its VM is gone. See e2b-live-fixture.ts for the host it needs;
// log in to --registry first, because E2B builds templates from registry images.
//   bun run example:e2e:e2b-ci-job --image <Rivet image@sha256> --registry <registry/path>
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {
  digestOf,
  ExecutionRecordSchema,
  ExecutionRuntimeSchema,
  executionSettled,
  FiniteProcessFactSchema,
  parseWorkloadTemplate,
  WorkloadExportReferenceSchema,
  WorkspaceResourceSchema,
} from "@pstdio/pocketcoder-contracts";
import { buildCiImage } from "./e2b-ci-image";
import { e2bLiveFixture } from "./e2b-live-fixture";
import { flag, waitFor } from "./local-process";

const live = await e2bLiveFixture();
// Each job first writes a report that names it, then ends its own way.
const jobs = {
  pass: { script: "true", maxAge: "10m" },
  fail: { script: "exit 3", maxAge: "10m" },
  deadline: { script: "sleep 600", maxAge: "90s" },
  cancel: { script: "sleep 600", maxAge: "10m" },
};
type Job = keyof typeof jobs;

try {
  const ci = await buildCiImage(resolve(live.tempDir, "ci-image"), `${flag("--registry")}/pocketcoder-ci`);
  const source = await Bun.file(resolve(import.meta.dir, "../workloads/finite-process.json")).json();
  let directory = "";
  for (const [name, job] of Object.entries(jobs)) {
    const manifest = structuredClone(source);
    manifest.metadata.name = `ci-${name}`;
    manifest.spec.image = ci.image;
    manifest.spec.runtime = ci.runtime;
    manifest.spec.adapters.main = {
      kind: "process",
      digest: ci.adapterDigest,
      protocol: "pocketcoder.process/v1",
      command: [
        "sh",
        "-c",
        `git --version > /outputs/report.txt && echo ${name} >> /outputs/report.txt && ${job.script}`,
      ],
    };
    manifest.spec.network = { mode: "unrestricted" };
    manifest.spec.resources = { cpu: "1", memory: "512Mi" };
    manifest.spec.lifecycle = {
      timeouts: { start: "2m", idle: "10m", maxAge: job.maxAge, disconnectGrace: "30s", terminateGrace: "2s" },
    };
    directory = (await live.e2bTemplate(parseWorkloadTemplate(manifest).manifest)).directory;
  }
  // Each job's output folder waits in controller storage until the controller publishes it.
  const controller = await live.startController(directory, {
    POCKETCODER_STORAGE_BACKEND: "filesystem",
    POCKETCODER_WORKSPACE_DATA_DIR: resolve(live.tempDir, "workspaces"),
    POCKETCODER_CHECKPOINT_DIR: resolve(live.tempDir, "checkpoints"),
  });
  const request = async (path: string, method = "GET", body?: unknown) => {
    const response = await fetch(`${controller.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${controller.ownerKey}`,
        "content-type": "application/json",
        "idempotency-key": randomUUID(),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
    return response.json();
  };

  // Starts one job in its own VM and returns once the controller has settled its outcome.
  async function run(name: Job) {
    const workspace = WorkspaceResourceSchema.parse(
      await request("/v1/workspaces", "POST", {
        external_id: randomUUID(),
        template: { name: `ci-${name}` },
      }),
    );
    await waitFor(
      async () => WorkspaceResourceSchema.parse(await request(`/v1/workspaces/${workspace.id}`)).state === "ready",
      300_000,
      `${name} ready`,
    );
    const vm = (await live.vms()).find((next) => next.metadata["pocketcoder-workspace-id"] === workspace.id)?.sandboxId;
    const runtime = ExecutionRuntimeSchema.parse(await request(`/v1/workspaces/${workspace.id}/execution-runtime`));
    const inputs = { workspaceId: workspace.id, incarnationId: runtime.incarnationId, objects: [] };
    const execution = {
      workspaceId: workspace.id,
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
      input: {},
      inputs: { ...inputs, digest: digestOf(inputs) },
      bindingSetDigest: digestOf([]),
    };
    await request(`/v1/workspaces/${workspace.id}/executions`, "POST", {
      acceptance: { ...facts, fingerprint: digestOf(facts) },
    });
    const path = `/v1/workspaces/${workspace.id}/executions/${execution.requestId}?owner=process&incarnationId=${encodeURIComponent(runtime.incarnationId)}`;
    const record = async () => ExecutionRecordSchema.parse(await request(path));
    if (name === "cancel") {
      await waitFor(async () => (await record()).phase === "running", 120_000, "cancel job running");
      await request(`/v1/workspaces/${workspace.id}/executions/${execution.requestId}/cancel`, "POST", {
        execution,
        cancelId: randomUUID(),
        scope: "operation",
      });
    }
    await waitFor(async () => executionSettled(await record()), 300_000, `${name} settled`);
    // The controller copies the outputs out of the VM, removes the VM, then publishes the outputs.
    await waitFor(() => live.gone(vm as string), 300_000, `${name} VM removed`);
    await waitFor(async () => Boolean((await record()).collection), 120_000, `${name} outputs published`);
    const settled = await record();
    const collection = WorkloadExportReferenceSchema.parse(settled.collection);
    const report = collection.objects.find((object) => object.name === "outputs/report.txt");
    const artifact = report
      ? await fetch(`${controller.baseUrl}/v1/workspaces/${workspace.id}/exports/${report.objectId}/content`, {
          headers: { authorization: `Bearer ${controller.ownerKey}` },
        }).then((response) => response.text())
      : null;
    const fact = FiniteProcessFactSchema.safeParse(settled.outcome).data;
    return {
      vm,
      phase: settled.phase,
      exitCode: fact?.exitCode ?? null,
      signal: fact?.signal ?? null,
      canceled: Boolean(settled.cancel),
      completeness: collection.completeness,
      errors: collection.errors,
      artifact,
    };
  }

  const results = Object.fromEntries(
    await Promise.all((Object.keys(jobs) as Job[]).map(async (name) => [name, await run(name)])),
  );
  console.log(JSON.stringify(results, null, 2));
  assert.equal(results.pass.exitCode, 0, "the passing job exits 0");
  assert.equal(results.fail.exitCode, 3, "the failing job keeps its exit code");
  assert.notEqual(results.deadline.exitCode, 0, "a job past its deadline does not pass");
  assert.ok(results.cancel.canceled && results.cancel.signal, "the canceled job was stopped by a signal");
  // Every job's report outlives its VM, including the jobs stopped by their deadline or a cancel.
  for (const name of Object.keys(jobs))
    assert.match(results[name]?.artifact ?? "", new RegExp(`^git version .*\\n${name}\\n$`), `${name} report kept`);
  assert.deepEqual(await live.vms(), [], "no VM remains");
  console.log(JSON.stringify({ revision: await live.revision(), image: ci.image }, null, 2));
} finally {
  await live.close();
}
