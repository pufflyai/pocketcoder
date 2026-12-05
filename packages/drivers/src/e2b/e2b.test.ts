import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeTemplateSnapshot, parseWorkloadTemplate } from "@pstdio/pocketcoder-contracts";
import { ProviderNotSubmittedError, type WorkspaceLaunch } from "@pstdio/pocketcoder-runtime-core";
import { FilesystemInputStorage } from "../filesystem/filesystem-inputs";
import { E2bDriver } from "./e2b";

const egressImage = `registry.example/egress@sha256:${"e".repeat(64)}`;

function inputs(root: string) {
  return {
    root: join(root, "projections"),
    storage: new FilesystemInputStorage(join(root, "canonical"), []),
    capacity: { bytes: 1024, files: 16 },
    privateRoots: [join(root, "canonical")],
    probeImage: `example.invalid/probe@sha256:${"0".repeat(64)}`,
  };
}

async function rivetLaunch(): Promise<WorkspaceLaunch> {
  const source = await Bun.file(new URL("../../../../examples/templates/rivet-pi.json", import.meta.url)).json();
  const parsed = parseWorkloadTemplate(source);
  const templateSnapshot = normalizeTemplateSnapshot({
    name: parsed.manifest.metadata.name,
    version: parsed.manifest.spec.version,
    digest: parsed.digest,
    spec: undefined as never,
    manifest: parsed.manifest,
  });
  const id = randomUUID();
  return {
    workspace: {
      id,
      launchAttempts: 1,
      templateDigest: parsed.digest,
      templateSnapshot,
      deadlineAt: new Date(Date.now() + 600_000),
      sourceDescriptor: null,
    },
    input: {
      workspace_id: id,
      server_url: "https://agents.example.test",
      registration_secret: "registration",
      template_digest: parsed.digest,
    },
    mounts: [],
    secrets: [],
  } as unknown as WorkspaceLaunch;
}

// A local stand-in for the self-hosted E2B control API. It records sandbox creates and refuses them.
// A failed build leaves its alias behind without the "default" tag that a finished build gets.
function fakeE2bApi(build: "missing" | "failed" | "built", createStatus = 507) {
  const tags = { default: "build" } as Record<string, string>;
  let aliasLookups = 0;
  const creates: Record<string, unknown>[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path.startsWith("/templates/aliases/")) {
        aliasLookups++;
        return build === "missing"
          ? Response.json({ code: 404, message: "not found" }, { status: 404 })
          : Response.json({ templateID: "template", public: false });
      }
      // E2B tags a build when it is requested, so a failed build still has the "default" tag.
      if (path === "/templates/template/tags") {
        return Response.json(
          Object.entries(tags).map(([tag, buildID]) => ({ tag, buildID, createdAt: new Date().toISOString() })),
        );
      }
      if (path === "/templates/template/builds/build/status") {
        const status = build === "built" ? "ready" : "error";
        return Response.json({ templateID: "template", buildID: "build", status, logs: [], logEntries: [] });
      }
      if (request.method === "POST" && path === "/v2/sandboxes") {
        creates.push((await request.json()) as Record<string, unknown>);
        return Response.json({ code: createStatus, message: "Test provider refused" }, { status: createStatus });
      }
      return new Response(null, { status: 404 });
    },
  });
  return { server, creates, tags, aliasLookups: () => aliasLookups };
}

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
      templateID: expect.stringMatching(/^pocketcoder-[0-9a-f]{20}$/),
      // The sandbox records the exact VM build it starts from, not just the recipe alias.
      metadata: {
        "pocketcoder-installation": "controller",
        "pocketcoder-workspace-id": launch.workspace.id,
        "pocketcoder-template-build": "build",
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
    await expect(driver.stop(ref)).rejects.toThrow("another workspace");
    expect(deletes).toBe(0);
    namespace = "controller";
    expect(await driver.inspectState(ref)).toMatchObject({ exists: true, running: false });
    await driver.stop(ref);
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
