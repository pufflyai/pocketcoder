import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderNotSubmittedError } from "@pstdio/pocketcoder-runtime-core";
import { readExportFiles } from "../filesystem/export-files";
import { E2bDriver } from "./e2b";
import { buildId, egressImage, fakeE2bApi, finiteProcess, inputs, rivetLaunch } from "./e2b-fixture.test";

test.each(["missing", "failed"] as const)(
  "E2B refuses a launch whose VM recipe build is %s, before it creates a sandbox",
  async (build) => {
    const root = await mkdtemp(join(tmpdir(), "pocketcoder-e2b-"));
    const api = fakeE2bApi(build);
    try {
      const driver = new E2bDriver({
        apiKey: "test-controller-key",
        apiUrl: api.server.url.origin,
        sandboxUrl: api.server.url.origin,
        namespace: "controller",
        egressImage,
        egressSigningKey: "signing",
        inputs: inputs(root),
      });
      const launched = driver.create(await rivetLaunch());
      await expect(launched).rejects.toBeInstanceOf(ProviderNotSubmittedError);
      await expect(launched).rejects.toThrow(/template:e2b/);
      expect(api.creates).toEqual([]);
    } finally {
      await api.server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("E2B keeps a restricted workspace private and limits its VM egress to the controller and allowed domains", async () => {
  const root = await mkdtemp(join(tmpdir(), "pocketcoder-e2b-"));
  const api = fakeE2bApi("built");
  try {
    const driver = new E2bDriver({
      apiKey: "test-controller-key",
      apiUrl: api.server.url.origin,
      sandboxUrl: api.server.url.origin,
      namespace: "controller",
      egressImage,
      egressSigningKey: "signing",
      inputs: inputs(root),
    });
    const launch = await rivetLaunch();
    await expect(driver.create(launch)).rejects.toThrow("Test provider refused");
    expect(api.creates).toHaveLength(1);
    expect(api.creates[0]).toMatchObject({
      // E2B can move the default tag before the create request reaches it.
      templateID: `template:${buildId}`,
      metadata: {
        "pocketcoder-installation": "controller",
        "pocketcoder-workspace-id": launch.workspace.id,
        "pocketcoder-template-build": buildId,
      },
      network: {
        allowPublicTraffic: false,
        denyOut: ["0.0.0.0/0"],
        allowOut: ["agents.example.test", "gateway.example.invalid"],
      },
    });
  } finally {
    await api.server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});

test("E2B refuses to stop a foreign workspace and distinguishes a provider error from a missing sandbox", async () => {
  const root = await mkdtemp(join(tmpdir(), "pocketcoder-e2b-"));
  let namespace = "other-controller";
  let status = 200;
  let deletes = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (request.method === "DELETE") {
        deletes++;
        return new Response(null, { status: 204 });
      }
      if (status !== 200) return Response.json({ code: status, message: "Test provider status" }, { status });
      return Response.json({
        sandboxID: "example",
        templateID: "template",
        metadata: { "pocketcoder-installation": namespace, "pocketcoder-workspace-id": "workspace" },
        state: "paused",
      });
    },
  });
  try {
    const driver = new E2bDriver({
      apiKey: "test-controller-key",
      apiUrl: server.url.origin,
      sandboxUrl: server.url.origin,
      namespace: "controller",
      inputs: inputs(root),
    });
    const ref = { kind: "e2b", id: "example", workspaceId: "workspace" };
    await expect(driver.stop(ref, 0)).rejects.toThrow("another workspace");
    expect(deletes).toBe(0);
    namespace = "controller";
    expect(await driver.inspectState(ref)).toMatchObject({ exists: true, running: false });
    await driver.stop(ref, 0);
    expect(deletes).toBe(1);
    status = 404;
    expect(await driver.inspectState(ref)).toMatchObject({ exists: false });
    status = 400;
    await expect(driver.inspectState(ref)).rejects.toThrow("Test provider status");
  } finally {
    await server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});

test("A second stop of the same VM joins the stop in progress", async () => {
  // The scheduler finalizes a slow termination again while the first stop still copies outputs.
  const root = await mkdtemp(join(tmpdir(), "pocketcoder-e2b-"));
  let deletes = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (request.method === "DELETE") {
        deletes++;
        return new Response(null, { status: 204 });
      }
      if (deletes) return Response.json({ code: 404, message: "not found" }, { status: 404 });
      return Response.json({
        sandboxID: "example",
        templateID: "template",
        metadata: { "pocketcoder-installation": "controller", "pocketcoder-workspace-id": "workspace" },
        state: "running",
      });
    },
  });
  try {
    const driver = new E2bDriver({
      apiKey: "test-controller-key",
      apiUrl: server.url.origin,
      sandboxUrl: server.url.origin,
      namespace: "controller",
      inputs: inputs(root),
    });
    const ref = { kind: "e2b", id: "example", workspaceId: "workspace" };
    await Promise.all([driver.stop(ref, 0), driver.stop(ref, 0)]);
    expect(deletes).toBe(1);
  } finally {
    await server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});

test("E2B launches a finite process template for a CI job and keeps its VM until outputs can be collected", async () => {
  const root = await mkdtemp(join(tmpdir(), "pocketcoder-e2b-"));
  const api = fakeE2bApi("built", 404);
  try {
    const driver = new E2bDriver({
      apiKey: "test-controller-key",
      apiUrl: api.server.url.origin,
      sandboxUrl: api.server.url.origin,
      namespace: "controller",
      egressImage,
      egressSigningKey: "signing",
      inputs: inputs(root),
    });
    const launch = await rivetLaunch(finiteProcess);
    // The controller's filesystem storage backs the job's output folder.
    const path = join(root, "storage", "finite-output-0");
    await mkdir(path, { recursive: true });
    launch.mounts.push({
      name: "finite-output-0",
      target: "/workspace/artifacts",
      source: { kind: "host-path", path },
    });
    // The launch reaches the provider; the fake API then refuses the create.
    await expect(driver.create(launch)).rejects.toThrow("Test provider refused");
    expect(api.creates).toHaveLength(1);
    // The VM outlives the deadline by the finalization window, so the controller can still copy outputs.
    const { finalizationSeconds } = launch.workspace.templateSnapshot.manifest?.spec.limits ?? {};
    expect(api.creates[0]?.timeout).toBeGreaterThan(600 + Number(finalizationSeconds) - 5);
  } finally {
    await api.server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});

test("A job whose VM is gone before its outputs were copied exports lost, not complete", async () => {
  const root = await mkdtemp(join(tmpdir(), "pocketcoder-e2b-"));
  const api = fakeE2bApi("built", 404);
  try {
    const driver = new E2bDriver({
      apiKey: "test-controller-key",
      apiUrl: api.server.url.origin,
      sandboxUrl: api.server.url.origin,
      namespace: "controller",
      egressImage,
      egressSigningKey: "signing",
      inputs: inputs(root),
    });
    const storage = join(root, "storage");
    const path = join(storage, "finite-output-0");
    await mkdir(path, { recursive: true });
    const launch = await rivetLaunch(finiteProcess);
    launch.mounts.push({
      name: "finite-output-0",
      target: "/workspace/artifacts",
      source: { kind: "host-path", path },
    });
    await expect(driver.create(launch)).rejects.toThrow("Test provider refused");
    // The stop finds no VM, so nothing was ever copied out of it.
    const outputs = [{ name: "finite-output-0", path, maxBytes: 1024, maxFiles: 16 }];
    await driver.stop({ kind: "e2b", id: "gone", workspaceId: launch.workspace.id, outputs }, 0);
    const exported = await readExportFiles(
      storage,
      ["finite-output-0"],
      { bytes: 1024, files: 16 },
      AbortSignal.timeout(5_000),
    );
    expect(exported).toEqual({ files: [], errors: ["outputs_lost"] });
  } finally {
    await api.server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});

test("E2B refuses controller folders other than finite job outputs", async () => {
  const root = await mkdtemp(join(tmpdir(), "pocketcoder-e2b-"));
  const api = fakeE2bApi("built", 404);
  try {
    const driver = new E2bDriver({
      apiKey: "test-controller-key",
      apiUrl: api.server.url.origin,
      sandboxUrl: api.server.url.origin,
      namespace: "controller",
      egressImage,
      egressSigningKey: "signing",
      inputs: inputs(root),
    });
    const launch = await rivetLaunch();
    launch.mounts.push({ name: "home", target: "/home/agent", source: { kind: "host-path", path: root } });
    const launched = driver.create(launch);
    await expect(launched).rejects.toBeInstanceOf(ProviderNotSubmittedError);
    await expect(launched).rejects.toThrow("host mounts");
    expect(api.creates).toEqual([]);
  } finally {
    await api.server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});

test("E2B reports a create the API refuses outright as never submitted", async () => {
  const root = await mkdtemp(join(tmpdir(), "pocketcoder-e2b-"));
  const api = fakeE2bApi("built", 404);
  try {
    const driver = new E2bDriver({
      apiKey: "test-controller-key",
      apiUrl: api.server.url.origin,
      sandboxUrl: api.server.url.origin,
      namespace: "controller",
      egressImage,
      egressSigningKey: "signing",
      inputs: inputs(root),
    });
    const launched = driver.create(await rivetLaunch());
    await expect(launched).rejects.toBeInstanceOf(ProviderNotSubmittedError);
    await expect(launched).rejects.toThrow("Test provider refused");
  } finally {
    await api.server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});

test("an older Git recipe uses its recorded build even after E2B moves the default tag", async () => {
  const root = await mkdtemp(join(tmpdir(), "pocketcoder-e2b-"));
  const api = fakeE2bApi("built", 404);
  try {
    const buildTag = `pc-build-${"a".repeat(20)}-${"b".repeat(24)}`;
    api.tags.default = "new";
    api.tags[buildTag] = "old";
    const driver = new E2bDriver({
      apiKey: "test-controller-key",
      apiUrl: api.server.url.origin,
      sandboxUrl: api.server.url.origin,
      namespace: "controller",
      inputs: inputs(root),
    });
    const launch = await rivetLaunch();
    launch.workspace.templateSnapshot.spec.recipe = {
      source: { url: "https://example.test/recipes.git", revision: "a".repeat(40), path: "recipe.json" },
      provider: {
        kind: "e2b",
        base_image: `ubuntu@sha256:${"f".repeat(64)}`,
        egress_image: egressImage,
        build_tag: buildTag,
        vm: { cpu_count: 2, memory_mib: 3072, disk_mib: 10240 },
        artifact: { kind: "e2b-template", id: "template", build: "old" },
      },
    };
    await expect(driver.create(launch)).rejects.toThrow("Test provider refused");
    expect(api.creates[0]).toMatchObject({
      templateID: `template:${buildTag}`,
      metadata: { "pocketcoder-template-build": "old" },
    });
    api.tags[buildTag] = "new";
    await expect(driver.create(launch)).rejects.toThrow("The recorded E2B build tag is unavailable");
    expect(api.aliasLookups()).toBe(0);
    expect(api.creates).toHaveLength(1);
  } finally {
    await api.server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});
