import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { digestOf, snapshotOf } from "@pstdio/pocketcoder-contracts";
import { createTestStoreFactory } from "@pstdio/pocketcoder-db/testing";
import { FakeDriver, fixtureTemplateEcho } from "@pstdio/pocketcoder-testkit";
import { DEFAULT_LIMITS, Scheduler, type WorkspaceDriver } from "../index";

const createStore = createTestStoreFactory();

// A slow stop, such as an E2B VM whose outputs are copied first, outlasts the sweep's stuck
// timeout. The sweep must not start a second cleanup that races the first to publish outputs.
test("a slow provider stop is not finalized twice by the sweep", async () => {
  const store = await createStore();
  const provider = new FakeDriver();
  let now = new Date("2026-09-16T12:00:00Z");
  let stops = 0;
  let finalizedOutputs = 0;
  let release = () => {};
  const stopped = new Promise<void>((resolve) => {
    release = resolve;
  });
  const driver: WorkspaceDriver = {
    kind: provider.kind,
    create: (launch) => provider.create(launch),
    createWarm: (launch) => provider.createWarm(launch),
    inspect: (ref) => provider.inspect(ref),
    list: () => provider.list(),
    listWarm: () => provider.listWarm(),
    purgeInput: (id) => provider.purgeInput(id),
    stop: async (ref) => {
      stops += 1;
      // A second stop means a second cleanup started; let both finish so the test reports it.
      if (stops > 1) release();
      await stopped;
      await provider.stop(ref);
    },
    remove: (ref) => provider.remove(ref),
  };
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
    driver,
    now: () => now,
    onError: () => {},
    connections: { isConnected: () => false, shutdown: () => false, signal: () => false, close: () => {} },
    secrets: { generate: () => randomUUID(), digest: (s: string) => new TextEncoder().encode(s) },
    limits: DEFAULT_LIMITS,
    workspaceServerUrl: "http://localhost",
    finalizeOutputs: async () => {
      finalizedOutputs += 1;
    },
  });
  await scheduler.tick();
  const active = await store.getWorkspace(id);
  if (!active?.providerRef) throw new Error("workspace did not launch");

  await scheduler.beginTermination(active, "failed", "child_exit_failure", now);
  now = new Date(now.getTime() + 600_000);
  await scheduler.sweep();
  release();
  await scheduler.drain();

  expect(stops).toBe(1);
  expect(finalizedOutputs).toBe(1);
  expect((await store.getWorkspace(id))?.state).toBe("failed");
});
