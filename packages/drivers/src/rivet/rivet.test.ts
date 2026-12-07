import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { normalizeTemplateSnapshot, parseWorkloadTemplate } from "@pstdio/pocketcoder-contracts";
import { ProviderNotSubmittedError, type WorkspaceLaunch } from "@pstdio/pocketcoder-runtime-core";
import { RivetDriver } from "./rivet";
import { dockerAvailable, startRivetEngine } from "./rivet-engine-fixture";
import { startRivetWorker } from "./rivet-worker-fixture";

function launch(source: unknown, serverUrl: string): WorkspaceLaunch {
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
      templateName: parsed.manifest.metadata.name,
      templateVersion: parsed.manifest.spec.version,
      templateDigest: parsed.digest,
      templateSnapshot,
      deadlineAt: new Date(Date.now() + 600_000),
      registrationExpiresAt: new Date(Date.now() + 60_000),
      sourceDescriptor: null,
    },
    input: {
      workspace_id: id,
      server_url: serverUrl,
      registration_secret: "registration",
      template_digest: parsed.digest,
    },
    mounts: [],
    secrets: [],
  } as unknown as WorkspaceLaunch;
}

describe.skipIf(!dockerAvailable)("Rivet workspace driver", () => {
  let engine: Awaited<ReturnType<typeof startRivetEngine>>;
  let worker: Awaited<ReturnType<typeof startRivetWorker>>;
  let driver: RivetDriver;
  let controller: Bun.Server<undefined>;
  const next = () => launch(worker.template, `http://127.0.0.1:${controller.port}`);

  beforeAll(async () => {
    // Holds each actor's control channel open without registering it, so actors stay up.
    controller = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request, server) => (server.upgrade(request) ? undefined : new Response(null, { status: 404 })),
      websocket: { message() {} },
    });
    engine = await startRivetEngine();
    worker = await startRivetWorker(engine);
    const token = await engine.clientToken();
    driver = new RivetDriver({ ...engine, token: () => token });
  }, 180_000);

  afterAll(async () => {
    await worker?.close();
    await engine?.close();
    await controller?.stop(true);
  }, 60_000);

  test("creates one running workspace actor and finds it again after a lost create reply", async () => {
    const launched = next();
    const ref = await driver.create(launched);
    expect(ref).toMatchObject({ kind: "rivet", workspaceId: launched.workspace.id });
    // Create returns once the actor runs, so admission can inspect it at once.
    expect(await driver.inspectState(ref)).toMatchObject({ exists: true, running: true, exitCode: null });
    // A lost create reply is found at once; restart discovery finds it once the listing catches up.
    expect((await driver.uncommittedProvider(launched.workspace, new Date()))?.id).toBe(ref.id);
    const discovered = {
      workspaceId: launched.workspace.id,
      templateDigest: launched.workspace.templateDigest,
      ref: { kind: "rivet", id: ref.id, workspaceId: launched.workspace.id },
    };
    const deadline = Date.now() + 15_000;
    while (!(await driver.list()).some((item) => item.ref.id === ref.id) && Date.now() < deadline) await Bun.sleep(250);
    expect(await driver.list()).toContainEqual(discovered);
  });

  test("reports the worker's installed workload, checked against the template pins", async () => {
    const launched = next();
    const ref = await driver.create(launched);
    const observed = await driver.inspect(ref);
    expect(observed.workload).toMatchObject({
      workspaceId: launched.workspace.id,
      incarnationId: observed.containerIdentity,
      templateDigest: launched.workspace.templateDigest,
      storage: { profile: "controller-readonly/v1" },
      adapters: { session: { kind: "service", protocol: "pocketcoder.execution/v1" } },
    });
    expect(observed.workload?.capabilities).toContain("ready-without-task");
    // Nothing publishes inputs into an actor yet, so it never claims immutable inputs.
    expect(observed.workload?.capabilities).not.toContain("immutable-inputs");

    const changed = structuredClone(worker.template);
    for (const adapter of Object.values(changed.spec.adapters)) adapter.digest = `sha256:${"f".repeat(64)}`;
    const mismatched = next();
    const other = await driver.create(launch(changed, mismatched.input.server_url));
    await expect(driver.inspect(other)).rejects.toThrow("adapter differs");
  });

  test("rejects a second service before creating a workspace actor", async () => {
    const template = structuredClone(worker.template);
    const extra = structuredClone(template.spec.services.session);
    extra.baseUrl = "http://127.0.0.1:3285";
    const source = { ...template, spec: { ...template.spec, services: { ...template.spec.services, extra } } };
    const launched = launch(source, next().input.server_url);
    await expect(driver.create(launched)).rejects.toThrow("one session service");
    expect(
      await driver.uncommittedProvider({ ...launched.workspace, registrationExpiresAt: null }, new Date()),
    ).toBeNull();
  });

  test("stopping a workspace destroys its actor", async () => {
    const launched = next();
    const ref = await driver.create(launched);
    await driver.stop(ref);
    expect(await driver.inspectState(ref)).toEqual({ exists: false, running: false, exitCode: null });
    expect((await driver.list()).map(({ workspaceId }) => workspaceId)).not.toContain(launched.workspace.id);
    await driver.remove(ref);
    expect(
      await driver.uncommittedProvider({ ...launched.workspace, registrationExpiresAt: null }, new Date()),
    ).toBeNull();
  });

  test("refuses a launch it cannot run before creating anything", async () => {
    const mounted = next();
    mounted.mounts = [{ name: "work", target: "/work", source: { kind: "host-path", path: "/tmp" } }];
    await expect(driver.create(mounted)).rejects.toBeInstanceOf(ProviderNotSubmittedError);
    // The agentOS sandbox always blocks private addresses, so a rule that allows them cannot hold.
    const gateway = { url: "https://gateway.example.invalid/v1", model: "fixture", policyRef: "gateway" };
    const source = worker.piTemplate(gateway, true);
    for (const rule of source.spec.network.mode === "restricted" ? source.spec.network.allow : [])
      Object.assign(rule, { allowPrivate: true });
    const restricted = launch(source, mounted.input.server_url);
    await expect(driver.create(restricted)).rejects.toBeInstanceOf(ProviderNotSubmittedError);
    const refused = new RivetDriver({ ...engine, token: () => "not-a-token" });
    await expect(refused.create(next())).rejects.toBeInstanceOf(ProviderNotSubmittedError);
    const live = (await driver.list()).map(({ workspaceId }) => workspaceId);
    expect(live).not.toContain(mounted.workspace.id);
    expect(live).not.toContain(restricted.workspace.id);
  });

  test("launches a template whose model access is a credential lease", async () => {
    const gateway = { url: "https://gateway.example.invalid/v1", model: "fixture", policyRef: "gateway" };
    const leased = launch(worker.piTemplate(gateway), `http://127.0.0.1:${controller.port}`);
    const ref = await driver.create(leased);
    const observed = await driver.inspect(ref);
    expect(observed.running).toBe(true);
    // The worker's Pi adapter seeds a conversation that is new to the workspace from the controller.
    expect(observed.workload?.adapters.pi?.capabilities).toContain("history-seed");
    await driver.remove(ref);
  });

  // The sandbox enforces the allowlist itself, and the worker installs pinned packages into it.
  test("launches a restricted template that adds a package to the agent's shell", async () => {
    const gateway = { url: "https://gateway.example.invalid/v1", model: "fixture", policyRef: "gateway" };
    const source = worker.piTemplate(gateway, true);
    Object.assign(source.spec, {
      packages: {
        cli: {
          name: "stand-in-cli",
          version: "1.0.0",
          url: "https://packages.example.invalid/stand-in.aospkg",
          digest: `sha256:${"c".repeat(64)}`,
          commands: ["stand-in"],
          env: {},
        },
      },
    });
    const ref = await driver.create(launch(source, `http://127.0.0.1:${controller.port}`));
    expect((await driver.inspect(ref)).workload?.capabilities).toContain("software-packages");
    await driver.remove(ref);
  });

  // Runs last, because it restarts the worker.
  test("an actor that the Engine restarts without its launch input destroys itself", async () => {
    const ref = await driver.create(next());
    await worker.restart();
    const deadline = Date.now() + 90_000;
    while ((await driver.inspectState(ref)).exists) {
      if (Date.now() > deadline) throw new Error("The restarted actor is still there.");
      // The gateway call wakes the actor on the new worker process, where it has no launch input.
      await driver.inspect(ref).catch(() => {});
      await Bun.sleep(500);
    }
  }, 120_000);
});
