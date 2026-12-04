// Runs the PocketCoder Rivet worker from source against a test Engine. Its descriptor and measured
// artifact sit under a temporary root, where a worker image would hold them at /opt/pocketcoder.
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { startRivetEngine } from "./rivet-engine-fixture";

const WORKER = resolve(import.meta.dir, "../../../rivet-worker/src/worker.ts");
const ARTIFACT = "/opt/pocketcoder/rivet-worker.ts";
export const RIVET_WORKER_IMAGE = `example.invalid/pocketcoder-rivet-worker@sha256:${"c".repeat(64)}`;
const SESSION_COMMAND = ["bun", ARTIFACT, "session", "echo"];
const CAPABILITIES = ["unknown-outcome", "request-lookup", "deduplicated-accept", "targeted-cancel"];
const route = (action: string) => ({
  method: "POST",
  path: `/executions/${action}`,
  query: [],
  responseMode: "buffered",
  maxRequestBytes: 1048576,
  maxResponseBytes: 8388608,
  deadlineSeconds: 30,
});

// An echo service template whose pins match the installed worker.
function echoTemplate(digest: string) {
  return {
    apiVersion: "pocketcoder.dev/v1",
    kind: "Template",
    metadata: { name: "rivet-echo" },
    spec: {
      version: "1.0.0",
      image: RIVET_WORKER_IMAGE,
      runtime: { digest, protocol: "pocketcoder.workload/v1" },
      profile: "service",
      adapters: {
        session: { kind: "service", digest, protocol: "pocketcoder.execution/v1", env: {}, service: "session" },
      },
      operations: {
        message: {
          adapter: "session",
          inputSchema: {
            type: "object",
            properties: { message: { type: "string" } },
            required: ["message"],
            additionalProperties: false,
          },
          requiredCapabilities: ["request-lookup", "deduplicated-accept", "targeted-cancel"],
          outputRoots: [],
        },
      },
      services: {
        session: {
          baseUrl: "http://127.0.0.1:3284",
          required: true,
          healthPath: "/healthz",
          routes: ["accept", "lookup", "cancel", "ack"].map(route),
          process: { command: SESSION_COMMAND, env: {} },
        },
      },
      previews: {},
      credentialSlots: {},
      resources: { cpu: "0.5", memory: "512Mi" },
      network: { mode: "unrestricted" },
      security: { writableMemoryPaths: ["/tmp", "/workspace"] },
      lifecycle: { timeouts: { start: "1m", maxAge: "10m" } },
      limits: {
        deadlineSeconds: 600,
        finalizationSeconds: 30,
        inputFileBytes: 1048576,
        stagedInputBytes: 8388608,
        inputFiles: 16,
        inFlightTransfers: 2,
        exportBytes: 1048576,
        exportFiles: 16,
        unreferencedInputRetentionSeconds: 600,
        exportRetentionSeconds: 600,
      },
    },
  };
}

export async function startRivetWorker(engine: Awaited<ReturnType<typeof startRivetEngine>>) {
  const root = await mkdtemp(join(tmpdir(), "pc-rivet-worker-"));
  await mkdir(join(root, "opt/pocketcoder"), { recursive: true });
  await copyFile(WORKER, join(root, ARTIFACT));
  const bytes = await Bun.file(join(root, ARTIFACT)).bytes();
  const digest = `sha256:${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`;
  await writeFile(
    join(root, "opt/pocketcoder/workload.json"),
    JSON.stringify({
      format: "pocketcoder.image/v1",
      codeRoots: ["/opt/pocketcoder"],
      runtime: {
        digest,
        protocol: "pocketcoder.workload/v1",
        artifact: ARTIFACT,
        command: ["bun", ARTIFACT],
        entrypoint: [],
      },
      adapters: {
        session: {
          kind: "service",
          baseUrl: "http://127.0.0.1:3284",
          healthPath: "/healthz",
          digest,
          protocol: "pocketcoder.execution/v1",
          artifact: ARTIFACT,
          capabilities: CAPABILITIES,
          command: SESSION_COMMAND,
          environment: [],
        },
      },
    }),
  );
  const tokenFile = join(root, "token");
  await writeFile(tokenFile, await engine.workerToken(), { mode: 0o600 });
  const child = Bun.spawn([process.execPath, "--no-env-file", WORKER], {
    env: {
      ...process.env,
      RIVET_ENDPOINT: engine.endpoint,
      RIVET_NAMESPACE: engine.namespace,
      RIVET_POOL: engine.pool,
      RIVET_TOKEN_FILE: tokenFile,
      POCKETCODER_WORKER_ROOT: root,
      POCKETCODER_WORKER_IMAGE: RIVET_WORKER_IMAGE,
      // Session journals land under the root, so closing removes them too.
      TMPDIR: root,
    },
    // An inherited stream would keep a caller's pipe open if the test process dies first.
    stdout: "ignore",
    stderr: "ignore",
  });
  return {
    template: echoTemplate(digest),
    async close() {
      // The Engine goes away with the test, so the worker need not drain its actors.
      child.kill("SIGKILL");
      await child.exited;
      await rm(root, { recursive: true, force: true });
    },
  };
}
