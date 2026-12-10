import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtimeTemplateDefinition, sessionTemplate } from "@pstdio/pocketcoder-contracts";
import { checkpointTransferOptions } from "../lifecycle/checkpoint-transfer-config";
import { createWorkspaceDriver } from "../lifecycle/lifecycle-resources";
import { workspaceProvider } from "../workspaces/provider-operations";
import { loadConfig } from "./config";
import { assertCompatibleBackends, e2bConfig } from "./e2b-config";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function keyFile(contents: string) {
  const directory = await mkdtemp(join(tmpdir(), "pocketcoder-e2b-config-"));
  directories.push(directory);
  const path = join(directory, "team-api-key");
  await writeFile(path, contents, { mode: 0o600 });
  return path;
}

async function selfHosted(overrides: Record<string, string | undefined> = {}) {
  return {
    POCKETCODER_WORKSPACE_SERVER_URL: "http://10.0.0.5:8091",
    POCKETCODER_E2B_API_URL: "http://e2b-api.e2b.svc:3000",
    POCKETCODER_E2B_SANDBOX_URL: "http://e2b-proxy.e2b.svc:3002",
    POCKETCODER_E2B_API_KEY_FILE: await keyFile(`e2b_${"0".repeat(40)}\n`),
    POCKETCODER_E2B_NAMESPACE: "reference",
    ...overrides,
  };
}

test("requires an explicit agent origin when E2B hosts the workspace", () => {
  expect(() => loadConfig({ POCKETCODER_E2B_NAMESPACE: "reference" })).toThrow("POCKETCODER_WORKSPACE_SERVER_URL");
});

test("connects to a private self-hosted E2B API and sandbox proxy with a controller-only key file", async () => {
  expect(e2bConfig(await selfHosted())).toEqual({
    apiKey: `e2b_${"0".repeat(40)}`,
    apiUrl: "http://e2b-api.e2b.svc:3000",
    sandboxUrl: "http://e2b-proxy.e2b.svc:3002",
    namespace: "reference",
  });
});

test.each([
  ["a missing sandbox proxy", { POCKETCODER_E2B_SANDBOX_URL: undefined }, "POCKETCODER_E2B_SANDBOX_URL"],
  ["an endpoint with embedded credentials", { POCKETCODER_E2B_API_URL: "http://user:pass@e2b:3000" }, "credentials"],
  ["an installation name with spaces", { POCKETCODER_E2B_NAMESPACE: "two words" }, "POCKETCODER_E2B_NAMESPACE"],
] as const)("refuses %s", async (_name, overrides, reason) => {
  const env = await selfHosted(overrides);
  expect(() => e2bConfig(env)).toThrow(reason);
});

test("refuses an empty key file", async () => {
  const env = await selfHosted({ POCKETCODER_E2B_API_KEY_FILE: await keyFile("\n") });
  expect(() => e2bConfig(env)).toThrow("E2B team key");
});

test("keeps finite job outputs in controller filesystem storage, without checkpoint transfers", async () => {
  const backends = { secretProvider: "disabled", inputProjection: true, warmPools: 0 } as const;
  expect(() => assertCompatibleBackends("e2b", { ...backends, storageBackend: "filesystem" })).not.toThrow();
  expect(() => assertCompatibleBackends("e2b", { ...backends, storageBackend: "controller-archive" })).toThrow(
    "E2B requires",
  );
  const root = await mkdtemp(join(tmpdir(), "pocketcoder-e2b-storage-"));
  directories.push(root);
  const config = loadConfig({
    POCKETCODER_STORAGE_BACKEND: "filesystem",
    POCKETCODER_WORKSPACE_DATA_DIR: join(root, "workspaces"),
    POCKETCODER_CHECKPOINT_DIR: join(root, "checkpoints"),
  });
  expect(checkpointTransferOptions({ ...config, e2b: e2bConfig(await selfHosted()) })).toBeUndefined();
});

test("configures E2B and Rivet together without a driver selector", async () => {
  const root = await mkdtemp(join(tmpdir(), "pocketcoder-runtime-config-"));
  directories.push(root);
  const config = loadConfig({
    ...(await selfHosted()),
    POCKETCODER_RIVET_ENDPOINT: "http://rivet:6420",
    POCKETCODER_RIVET_NAMESPACE: "default",
    POCKETCODER_RIVET_POOL: "default",
    POCKETCODER_RIVET_TOKEN_FILE: await keyFile("client-token"),
    POCKETCODER_INPUT_STORAGE: JSON.stringify({
      root: join(root, "inputs"),
      projection: {
        root: join(root, "projection"),
        probeImage: `registry.example/probe@sha256:${"a".repeat(64)}`,
        capacity: { bytes: 1024, files: 1 },
      },
      limits: { fileBytes: 1024, stagedBytes: 1024, files: 1, transfers: 1, transferMs: 1000, retentionMs: 1000 },
      principal: { bytes: 1024, files: 1 },
      instance: { bytes: 1024, files: 1 },
      headroom: { bytes: 1024, files: 1 },
    }),
  });
  expect(config.e2b?.namespace).toBe("reference");
  expect(config.rivet?.namespace).toBe("default");

  const digest = `sha256:${"a".repeat(64)}`;
  const base = sessionTemplate({
    name: "echo",
    version: "1.0.0",
    image: `registry.example/echo@${digest}`,
    runtimeDigest: digest,
    producer: { digest, command: ["echo"] },
  });
  const provider = workspaceProvider(createWorkspaceDriver(config));
  for (const [kind, expected] of [
    ["agent", "rivet"],
    ["workload", "e2b"],
  ] as const) {
    const { policy, workload } = runtimeTemplateDefinition({ ...base, kind });
    expect(provider.summary({ manifest: workload, spec: policy }).kind).toBe(expected);
  }
  const echo = { ...base, kind: "agent" as const };
  const echoPolicy = runtimeTemplateDefinition(echo).policy;
  expect(provider.summary({ manifest: echo, spec: echoPolicy }).unsupportedOperations).toContain("attachments");
  expect(() =>
    provider.require("attachments", { providerKind: "rivet", templateSnapshot: { manifest: echo, spec: echoPolicy } }),
  ).toThrow("do not support attachments");

  const pi = {
    ...sessionTemplate({
      name: "pi",
      version: "1.0.0",
      image: `registry.example/pi@${digest}`,
      runtimeDigest: digest,
      producer: { digest, command: ["session", "pi"] },
    }),
    kind: "agent" as const,
  };
  pi.spec.operations.message?.requiredCapabilities.push("immutable-inputs");
  const piPolicy = runtimeTemplateDefinition(pi).policy;
  expect(provider.summary({ manifest: pi, spec: piPolicy }).unsupportedOperations).not.toContain("attachments");
  expect(() =>
    provider.require("attachments", { providerKind: "rivet", templateSnapshot: { manifest: pi, spec: piPolicy } }),
  ).not.toThrow();

  const { policy } = runtimeTemplateDefinition(base);
  expect(() => provider.validate({ manifest: base, spec: policy })).toThrow("kind must be agent or workload");
});
