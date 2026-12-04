import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { normalizeTemplateSnapshot, parseWorkloadTemplate } from "@pstdio/pocketcoder-contracts";
import { ProviderNotSubmittedError, type WorkspaceLaunch } from "@pstdio/pocketcoder-runtime-core";
import { RivetDriver } from "./rivet";
import { dockerAvailable, startRivetEngine } from "./rivet-engine-fixture";

async function launch(): Promise<WorkspaceLaunch> {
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
      registrationExpiresAt: new Date(Date.now() + 60_000),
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

describe.skipIf(!dockerAvailable)("Rivet workspace driver", () => {
  let engine: Awaited<ReturnType<typeof startRivetEngine>>;
  let driver: RivetDriver;

  beforeAll(async () => {
    engine = await startRivetEngine();
    driver = new RivetDriver({
      endpoint: engine.endpoint,
      namespace: engine.namespace,
      pool: engine.pool,
      token: await engine.clientToken(),
    });
  }, 180_000);

  afterAll(async () => {
    await engine?.close();
  });

  test("creates one workspace actor and finds it again after a lost create reply", async () => {
    const next = await launch();
    const ref = await driver.create(next);
    expect(ref).toMatchObject({ kind: "rivet", workspaceId: next.workspace.id });
    // A lost create reply is found at once; restart discovery finds it once the listing catches up.
    expect((await driver.uncommittedProvider(next.workspace, new Date()))?.id).toBe(ref.id);
    const discovered = {
      workspaceId: next.workspace.id,
      templateDigest: next.workspace.templateDigest,
      ref: { kind: "rivet", id: ref.id, workspaceId: next.workspace.id },
    };
    const deadline = Date.now() + 15_000;
    while (!(await driver.list()).some((item) => item.ref.id === ref.id) && Date.now() < deadline) await Bun.sleep(250);
    expect(await driver.list()).toContainEqual(discovered);
    expect(await driver.inspectState(ref)).toMatchObject({ exists: true, exitCode: null });
  });

  test("stopping a workspace destroys its actor", async () => {
    const next = await launch();
    const ref = await driver.create(next);
    await driver.stop(ref);
    expect(await driver.inspectState(ref)).toEqual({ exists: false, running: false, exitCode: null });
    expect((await driver.list()).map(({ workspaceId }) => workspaceId)).not.toContain(next.workspace.id);
    await driver.remove(ref);
    expect(await driver.uncommittedProvider({ ...next.workspace, registrationExpiresAt: null }, new Date())).toBeNull();
  });

  test("refuses a launch it cannot run before creating anything", async () => {
    const next = await launch();
    next.mounts = [{ name: "work", target: "/work", source: { kind: "host-path", path: "/tmp" } }];
    await expect(driver.create(next)).rejects.toBeInstanceOf(ProviderNotSubmittedError);
    const refused = new RivetDriver({
      endpoint: engine.endpoint,
      namespace: engine.namespace,
      pool: engine.pool,
      token: "not-a-token",
    });
    await expect(refused.create(await launch())).rejects.toBeInstanceOf(ProviderNotSubmittedError);
    expect((await driver.list()).map(({ workspaceId }) => workspaceId)).not.toContain(next.workspace.id);
  });
});
