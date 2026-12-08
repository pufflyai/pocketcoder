import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { digestOf, snapshotOf } from "@pstdio/pocketcoder-contracts";
import { createTestStoreFactory } from "@pstdio/pocketcoder-db/testing";
import { FakeDriver, fixtureTemplateEcho } from "@pstdio/pocketcoder-testkit";
import { DEFAULT_LIMITS, Scheduler } from "../index";

const createStore = createTestStoreFactory();

test("scheduler observes provisioning providers before cancellation and still enforces deadlines when inspection fails", async () => {
  const store = await createStore();
  const provider = new FakeDriver();
  let inspected = 0;
  let unavailable = false;
  // Provider API boundary: observation must not bypass lifecycle enforcement.
  provider.inspect = async () => {
    inspected++;
    if (unavailable) throw new Error("provider unavailable");
    return { exists: true, running: true, exitCode: null };
  };
  let now = new Date("2026-09-18T12:00:00Z");
  const principal = await store.createPrincipal("test", ["admin"], ["*"]);
  const parsed = fixtureTemplateEcho();
  const template = (
    await store.upsertTemplate({
      name: parsed.manifest.metadata.name,
      version: parsed.manifest.spec.version,
      digest: parsed.digest,
      description: null,
      spec: parsed.manifest.spec,
    })
  ).row;
  const id = randomUUID();
  await store.insertWorkspace({
    id,
    principalId: principal.id,
    externalId: id,
    idempotencyKey: id,
    requestDigest: digestOf({ id }),
    templateId: template.id,
    templateSnapshot: snapshotOf(parsed),
    launchInput: {},
    metadata: {},
    deadlineAt: new Date(now.getTime() + 3600000),
    createdAt: now,
  });
  const scheduler = new Scheduler({
    store,
    driver: provider,
    now: () => now,
    onError: () => {},
    connections: { isConnected: () => false, shutdown: () => false, signal: () => false, close: () => {} },
    secrets: { generate: () => randomUUID(), digest: (s: string) => new TextEncoder().encode(s) },
    limits: DEFAULT_LIMITS,
    workspaceServerUrl: "http://localhost",
  });
  await scheduler.tick();
  await scheduler.sweep();
  expect(inspected).toBe(1);
  expect((await store.getWorkspace(id))?.state).toBe("provisioning");
  unavailable = true;
  now = new Date(now.getTime() + 7200000);
  await scheduler.sweep();
  expect((await store.getWorkspace(id))?.state).not.toBe("provisioning");
});

test("a launch the provider refuses fails promptly as launch_refused and stops its provider", async () => {
  const store = await createStore();
  const provider = new FakeDriver();
  provider.refuseLaunches = true;
  const now = new Date("2026-09-18T12:00:00Z");
  const principal = await store.createPrincipal("test", ["admin"], ["*"]);
  const parsed = fixtureTemplateEcho();
  const template = (
    await store.upsertTemplate({
      name: parsed.manifest.metadata.name,
      version: parsed.manifest.spec.version,
      digest: parsed.digest,
      description: null,
      spec: parsed.manifest.spec,
    })
  ).row;
  const id = randomUUID();
  await store.insertWorkspace({
    id,
    principalId: principal.id,
    externalId: id,
    idempotencyKey: id,
    requestDigest: digestOf({ id }),
    templateId: template.id,
    templateSnapshot: snapshotOf(parsed),
    launchInput: {},
    metadata: {},
    deadlineAt: new Date(now.getTime() + 3600000),
    createdAt: now,
  });
  const scheduler = new Scheduler({
    store,
    driver: provider,
    now: () => now,
    onError: () => {},
    connections: { isConnected: () => false, shutdown: () => false, signal: () => false, close: () => {} },
    secrets: { generate: () => randomUUID(), digest: (s: string) => new TextEncoder().encode(s) },
    limits: DEFAULT_LIMITS,
    workspaceServerUrl: "http://localhost",
  });
  await scheduler.tick();
  // Well before the start timeout: the refusal alone ends the launch.
  await scheduler.sweep();
  expect(await store.getWorkspace(id)).toMatchObject({ state: "failed", reasonCode: "launch_refused" });
  expect(provider.stopped).toHaveLength(1);
});

test("E2B development services expire after the idle limit while finite jobs and Rivet sessions keep running", async () => {
  const store = await createStore();
  const start = new Date("2026-09-18T12:00:00Z");
  const now = new Date(start.getTime() + 40_000);
  const principal = await store.createPrincipal("idle-test", ["admin"], ["*"]);
  const parsed = fixtureTemplateEcho();
  const snapshot = snapshotOf(parsed);
  snapshot.spec.timeouts.idle = "30s";
  const template = (
    await store.upsertTemplate({
      name: snapshot.name,
      version: snapshot.version,
      digest: snapshot.digest,
      description: null,
      spec: snapshot.spec,
    })
  ).row;
  const driver = new FakeDriver();
  driver.inspect = async (ref) => ({ exists: true, running: true, exitCode: null, containerIdentity: ref.id });
  const scheduler = new Scheduler({
    store,
    driver,
    now: () => now,
    connections: { isConnected: () => true, shutdown: () => true, signal: () => false, close: () => {} },
    secrets: { generate: randomUUID, digest: (s: string) => new TextEncoder().encode(s) },
    limits: DEFAULT_LIMITS,
    workspaceServerUrl: "http://localhost",
  });
  const cases = [
    { providerKind: "e2b", profile: "service", hasDisplay: true, lastActivityAt: start, reason: "idle_expired" },
    { providerKind: "e2b", profile: "service", hasDisplay: true, lastActivityAt: now, reason: null },
    { providerKind: "e2b", profile: "service", hasDisplay: false, lastActivityAt: start, reason: null },
    { providerKind: "e2b", profile: "finite-process", hasDisplay: false, lastActivityAt: start, reason: null },
    { providerKind: "rivet", profile: "service", hasDisplay: true, lastActivityAt: start, reason: null },
  ] as const;
  for (const { providerKind, profile, hasDisplay, lastActivityAt, reason } of cases) {
    const id = randomUUID();
    await store.insertWorkspace({
      id,
      principalId: principal.id,
      externalId: id,
      idempotencyKey: id,
      requestDigest: digestOf({ id }),
      templateId: template.id,
      templateSnapshot: {
        ...snapshot,
        spec: { ...snapshot.spec, display: hasDisplay ? { mode: "desktop" } : undefined },
      },
      launchInput: {},
      metadata: {},
      deadlineAt: new Date(start.getTime() + 300_000),
      createdAt: start,
    });
    const ref = { kind: providerKind, id };
    await store.transition(id, {
      from: ["queued"],
      to: "provisioning",
      at: start,
      patch: { providerKind, providerRef: ref },
    });
    expect(
      await store.bindWorkspaceRuntime(id, { incarnationId: id, containerIdentity: id, profile, producer: null }, ref),
    ).toBe(true);
    await store.transition(id, { from: ["provisioning"], to: "connected", at: start });
    await store.transition(id, { from: ["connected"], to: "ready", at: start, patch: { lastActivityAt } });
    await scheduler.sweep();
    expect((await store.getWorkspace(id))?.reasonCode ?? null).toBe(reason);
  }
});
