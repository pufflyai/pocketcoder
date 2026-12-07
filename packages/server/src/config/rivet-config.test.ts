import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config";
import { rivetConfig } from "./rivet-config";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function tokenFile(contents: string) {
  const directory = await mkdtemp(join(tmpdir(), "pocketcoder-rivet-config-"));
  directories.push(directory);
  const path = join(directory, "token");
  await writeFile(path, contents, { mode: 0o600 });
  return path;
}

async function engine(overrides: Record<string, string | undefined> = {}) {
  return {
    POCKETCODER_WORKSPACE_SERVER_URL: "http://pocketcoder-agent.pocketcoder.svc:8091",
    POCKETCODER_RIVET_ENDPOINT: "http://rivet-engine.pocketcoder-rivet.svc:6420",
    POCKETCODER_RIVET_NAMESPACE: "default",
    POCKETCODER_RIVET_POOL: "default",
    POCKETCODER_RIVET_TOKEN_FILE: await tokenFile("client-token\n"),
    ...overrides,
  };
}

test("connects to a Rivet Engine pool with a client token read from its mounted file on every call", async () => {
  const env = await engine();
  const config = rivetConfig(env);
  expect(config).toMatchObject({
    endpoint: "http://rivet-engine.pocketcoder-rivet.svc:6420",
    namespace: "default",
    pool: "default",
  });
  expect(config.token()).toBe("client-token");
  // The operator replaces the one-day token in place; the controller picks it up without a restart.
  await writeFile(env.POCKETCODER_RIVET_TOKEN_FILE, "next-token\n");
  expect(config.token()).toBe("next-token");
  expect(loadConfig({ ...env, POCKETCODER_DRIVER: "rivet" })).toMatchObject({ driverKind: "rivet" });
});

test.each([
  ["a missing agent origin", { POCKETCODER_WORKSPACE_SERVER_URL: undefined }, "POCKETCODER_WORKSPACE_SERVER_URL"],
  ["a missing pool", { POCKETCODER_RIVET_POOL: undefined }, "POCKETCODER_RIVET_POOL"],
  [
    "an endpoint with embedded credentials",
    { POCKETCODER_RIVET_ENDPOINT: "http://ns:token@rivet:6420" },
    "credentials",
  ],
  ["a missing token file", { POCKETCODER_RIVET_TOKEN_FILE: undefined }, "POCKETCODER_RIVET_TOKEN_FILE"],
] as const)("refuses %s", async (_name, overrides, reason) => {
  const env = await engine(overrides);
  expect(() => rivetConfig(env)).toThrow(reason);
});

test("refuses an empty token file and persistent storage", async () => {
  const empty = await engine({ POCKETCODER_RIVET_TOKEN_FILE: await tokenFile("\n") });
  expect(() => rivetConfig(empty)).toThrow("client token");
  const env = await engine();
  expect(() =>
    loadConfig({
      ...env,
      POCKETCODER_DRIVER: "rivet",
      POCKETCODER_STORAGE_BACKEND: "filesystem",
      POCKETCODER_WORKSPACE_DATA_DIR: "/tmp/work",
      POCKETCODER_CHECKPOINT_DIR: "/tmp/checkpoints",
    }),
  ).toThrow("Rivet requires");
});
