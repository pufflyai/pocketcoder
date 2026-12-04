import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkpointTransferOptions } from "../lifecycle/checkpoint-transfer-config";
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
  expect(() => loadConfig({ POCKETCODER_DRIVER: "e2b" })).toThrow("POCKETCODER_WORKSPACE_SERVER_URL");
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
  expect(checkpointTransferOptions({ ...config, driverKind: "e2b" })).toBeUndefined();
});
