import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderNotSubmittedError } from "@pstdio/pocketcoder-runtime-core";
import { DockerDriver } from "../docker/docker";
import { finiteProcess, rivetLaunch } from "../e2b/e2b-fixture.test";
import { KubernetesDriver } from "../kubernetes/kubernetes";

// A CI job that asks for its own container engine.
function engineLaunch() {
  return rivetLaunch((source) => {
    finiteProcess(source);
    source.spec.network = { mode: "unrestricted" };
    source.spec.containerEngine = { memory: "2Gi", diskBytes: 4 * 1024 ** 3 };
  });
}

// Only the E2B driver keeps the engine's privilege inside a VM. The others refuse before they
// create anything, so the workspace fails at launch instead of running without the engine.
test("Docker and Kubernetes refuse a job that asks for a container engine", async () => {
  const root = await mkdtemp(join(tmpdir(), "pocketcoder-engine-"));
  const missing = join(root, "missing-binary");
  try {
    const drivers = [
      new DockerDriver({ dockerBin: missing, inputDir: join(root, "input") }),
      new KubernetesDriver({ namespace: "synthetic-only", kubectlBin: missing }),
    ];
    for (const driver of drivers) {
      const launched = driver.create(await engineLaunch());
      await expect(launched).rejects.toBeInstanceOf(ProviderNotSubmittedError);
      await expect(launched).rejects.toThrow("container engine");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
