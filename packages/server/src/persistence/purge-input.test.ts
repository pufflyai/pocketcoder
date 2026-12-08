import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestStoreFactory } from "@pstdio/pocketcoder-db/testing";
import { DockerDriver } from "@pstdio/pocketcoder-drivers";
import { DEFAULT_LIMITS, ProviderNotSubmittedError } from "@pstdio/pocketcoder-runtime-core";
import { server } from "./persistence-support.test";
import { failedAllocation } from "./purge-support.test";

const createStore = createTestStoreFactory();

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture() {
  const app = await failedAllocation(await createStore());
  const inputDir = await mkdtemp(join(tmpdir(), "pc-purge-input-"));
  roots.push(inputDir);
  const docker = new DockerDriver({ inputDir });
  // Exercise real provider-file cleanup with the existing in-memory runtime.
  Object.assign(app.driver, { purgeInput: (id: string) => docker.purgeInput(id) });
  await app.store.updateWorkspace(app.workspace.id, { providerRef: null }, new Date());
  const input = join(inputDir, `${app.workspace.id}.json`);
  const egress = join(inputDir, `${app.workspace.id}-egress.json`);
  await writeFile(input, "synthetic launch input left before provider reference commit");
  await writeFile(egress, "synthetic egress input");
  return { ...app, input, egress };
}

test("purge removes provider input artifacts even without a recorded provider", async () => {
  const app = await fixture();
  const operation = (await (await app.purge()).json()) as { id: string };
  await app.persistence.retryPurges();
  expect(await app.store.getOperation(operation.id)).toMatchObject({ state: "succeeded" });
  expect(await Bun.file(app.input).exists()).toBe(false);
  expect(await Bun.file(app.egress).exists()).toBe(false);
});

test("provider input cleanup failure keeps purge pending and retries", async () => {
  const app = await fixture();
  await rm(app.input);
  await mkdir(app.input);
  const operation = (await (await app.purge()).json()) as { id: string };
  await app.persistence.retryPurges();
  expect(await app.store.getOperation(operation.id)).toMatchObject({ state: "pending", completedAt: null });
  await rm(app.input, { recursive: true });
  await app.persistence.retryPurges();
  expect(await app.store.getOperation(operation.id)).toMatchObject({ state: "succeeded" });
  expect(await Bun.file(app.egress).exists()).toBe(false);
});

test.each(["exhausted", "requeued"])(
  "purge settles when a Kubernetes launch is %s without submitting a Job",
  async (mode) => {
    const app = await server(await createStore());
    Object.assign(app.driver, {
      kind: "kubernetes",
      create() {
        throw new ProviderNotSubmittedError(new Error("provider admission was refused before submission"));
      },
    });
    const response = await app.request("/v1/workspaces", {
      method: "POST",
      headers: { "idempotency-key": "never-submitted" },
      body: JSON.stringify({ external_id: "never-submitted", template: { name: "fixture-persistent" } }),
    });
    expect(response.status).toBe(201);
    const { id } = (await response.json()) as { id: string };
    if (mode === "exhausted") {
      for (let attempt = 0; attempt < DEFAULT_LIMITS.maxLaunchAttempts; attempt++) await app.scheduler.tick();
      expect(await app.store.getWorkspace(id)).toMatchObject({
        state: "failed",
        reasonCode: "launch_failed",
        providerRef: null,
      });
    } else {
      await app.scheduler.tick();
      const queued = await app.store.getWorkspace(id);
      expect(queued).toMatchObject({ state: "queued", providerRef: null });
      expect(queued?.launchAttempts).toBeGreaterThan(0);
      const canceled = await app.request(`/v1/workspaces/${id}/cancel`, { method: "POST" });
      expect(await canceled.json()).toMatchObject({ state: "canceled" });
    }
    const purge = await app.request(`/v1/workspaces/${id}/purge`, {
      method: "POST",
      headers: { "idempotency-key": "purge-never-submitted" },
      body: "{}",
    });
    expect(purge.status).toBe(202);
    const operation = (await purge.json()) as { id: string };
    await app.persistence.retryPurges();
    expect(await app.store.getOperation(operation.id)).toMatchObject({ state: "succeeded" });
  },
);
