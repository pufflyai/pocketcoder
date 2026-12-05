// Shared setup for the release upgrade probe. The upgrade harness copies this folder into a
// checkout of an earlier release, so every helper here must also work with that release's code.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { issueMachineKey } from "@pstdio/pocketcoder-auth";
import { DatabaseStore } from "@pstdio/pocketcoder-db";
import { FilesystemInputStorage, FilesystemStorageDriver } from "@pstdio/pocketcoder-drivers";
import { DEFAULT_LIMITS, type Store } from "@pstdio/pocketcoder-runtime-core";
import { PocketCoderClient } from "@pstdio/pocketcoder-sdk";
import { FakeDriver } from "@pstdio/pocketcoder-testkit";
import { buildServer } from "../app";
import { sessionStorageCapacity } from "../sessions/storage-fixture.test";

export const PEPPER = "upgrade-rollback-pepper";
export const PROFILE = "upgrade-profile";
const BASE_URL = "http://127.0.0.1:8090";

export interface ProbeKey {
  id: string;
  token: string;
}

// Identities written by the seed. The keys are disposable test keys for one run.
export interface ProbeState {
  principalId: string;
  templateId: string;
  producerPort: number;
  keys: { owner: ProbeKey; reader: ProbeKey; revoked: ProbeKey };
  workspaces: { active: string; stopped: string; purged: string };
  checkpointId: string;
  outputName: string;
  sessions: { bound: string; unbound: string };
  requests: { completed: string; published: string; stopped: string; pending: string };
  inputId: string;
}

// `root` holds the files a deployment keeps outside its database: deletion journal, inputs,
// storage and the probe's own state. A restore swaps only the database or PGlite folder.
export interface ProbeEnv {
  root: string;
  databaseUrl?: string;
  pgliteDir?: string;
}

export function probePaths(root: string) {
  return {
    state: join(root, "state.json"),
    journal: join(root, "journal"),
    pglite: join(root, "pglite"),
    inputs: join(root, "inputs"),
    workspaces: join(root, "storage", "workspaces"),
    checkpoints: join(root, "storage", "checkpoints"),
    producer: join(root, "producer"),
    outputs: join(root, "producer", "outputs"),
  };
}

export async function readState(root: string) {
  return JSON.parse(await readFile(probePaths(root).state, "utf8")) as ProbeState;
}

export async function writeState(root: string, state: ProbeState) {
  await writeFile(probePaths(root).state, JSON.stringify(state, null, 2));
}

// The deletion journal lives outside the database, as a deployment keeps it on its own volume.
export async function openProbeStore({ root, databaseUrl, pgliteDir }: ProbeEnv) {
  const paths = probePaths(root);
  if (databaseUrl)
    return DatabaseStore.openPostgres({ url: databaseUrl, schema: "pocketcoder", journalDir: paths.journal });
  return DatabaseStore.openPGlite(pgliteDir ?? paths.pglite, { journalDir: paths.journal });
}

export async function insertKey(store: Store, principalId: string, scopes: string[]) {
  const key = issueMachineKey(PEPPER);
  await store.insertMachineKey({
    id: key.id,
    principalId,
    secretDigest: key.secretDigest,
    scopes,
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 7 * 86_400_000),
    revokedAt: null,
    lastUsedAt: null,
  });
  return { id: key.id, token: key.token };
}

// The real HTTP app of the tree that runs this file. Nothing starts in the background, so reads
// see exactly what the database holds.
export async function publicServer(store: Store, root: string) {
  const paths = probePaths(root);
  await mkdir(paths.inputs, { recursive: true });
  const storageDriver = new FilesystemStorageDriver({
    workspaceRoot: paths.workspaces,
    checkpointRoot: paths.checkpoints,
  });
  const server = buildServer({
    store,
    driver: new FakeDriver(),
    storageDriver,
    pepper: PEPPER,
    limits: DEFAULT_LIMITS,
    workspaceServerUrl: "http://127.0.0.1:0",
    sessionQueueLimits: { count: 8, bytes: 1048576 },
    sessionEventPollMs: 10,
    inputStorageOptions: {
      driver: new FilesystemInputStorage(paths.inputs, []),
      // Staged inputs must outlive the whole upgrade and rollback run.
      limits: {
        fileBytes: 1048576,
        stagedBytes: 8388608,
        files: 16,
        transfers: 2,
        transferMs: 1000,
        retentionMs: 7 * 86_400_000,
      },
      capacity: async () => sessionStorageCapacity(),
    },
  });
  const fetchApp = ((input: string | URL | Request, init?: RequestInit) =>
    server.app.request(input instanceof Request ? input : input.toString(), init)) as typeof fetch;
  return {
    server,
    storageDriver,
    client: (token: string) => new PocketCoderClient({ baseUrl: BASE_URL, apiKey: token, fetch: fetchApp }),
    request(token: string, path: string, init: RequestInit = {}) {
      return server.app.request(path, {
        ...init,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers ?? {}) },
      });
    },
    async close() {
      await server.executionDispatcher.stop();
      await server.scheduler.drain();
      await server.persistence.drain();
      await server.scheduler.drain();
    },
  };
}

export async function waitFor(condition: () => Promise<boolean>, what: string, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}
