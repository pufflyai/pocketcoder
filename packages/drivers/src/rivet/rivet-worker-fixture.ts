// Runs the PocketCoder Rivet worker from source against a test Engine. Its descriptor and measured
// artifact sit under a temporary root, where a worker image would hold them at /opt/pocketcoder.
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { startRivetEngine } from "./rivet-engine-fixture";

const WORKER = resolve(import.meta.dir, "../../../rivet-worker/src/worker.ts");
const ARTIFACT = "/opt/pocketcoder/rivet-worker.ts";
export const RIVET_WORKER_IMAGE = `example.invalid/pocketcoder-rivet-worker@sha256:${"c".repeat(64)}`;
// The worker runs every adapter in-process; the last word of the command picks its runner.
const ECHO_COMMAND = ["bun", ARTIFACT, "session", "echo"];
const PI_COMMAND = ["bun", ARTIFACT, "session", "pi"];
const PI_ENVIRONMENT = ["PI_GATEWAY_URL", "PI_GATEWAY_MODEL", "PI_GATEWAY_BEARER_FILE", "PI_AGENT_INSTRUCTIONS"];
// Each conversation has its own runner state, so sibling sessions can share one actor.
const CAPABILITIES = [
  "unknown-outcome",
  "request-lookup",
  "deduplicated-accept",
  "targeted-cancel",
  "parallel-conversations",
];
const route = (action: string) => ({
  method: "POST",
  path: `/executions/${action}`,
  query: [],
  responseMode: "buffered",
  maxRequestBytes: 1048576,
  maxResponseBytes: 8388608,
  deadlineSeconds: 30,
});

type ServiceTemplate = {
  name: string;
  adapter: string;
  command: string[];
  env: Record<string, string>;
  credentialSlots: Record<string, unknown>;
  network: { mode: "unrestricted" } | { mode: "restricted"; allow: { domain: string; ports: number[] }[] };
};

// A service template whose pins match the installed worker.
function serviceTemplate(digest: string, t: ServiceTemplate) {
  return {
    apiVersion: "pocketcoder.dev/v1",
    kind: "Template",
    metadata: { name: t.name },
    spec: {
      version: "1.0.0",
      image: RIVET_WORKER_IMAGE,
      runtime: { digest, protocol: "pocketcoder.workload/v1" },
      profile: "service",
      adapters: {
        [t.adapter]: { kind: "service", digest, protocol: "pocketcoder.execution/v1", env: {}, service: "session" },
      },
      operations: {
        message: {
          adapter: t.adapter,
          inputSchema: {
            type: "object",
            properties: { message: { type: "string" } },
            required: ["message"],
            additionalProperties: false,
          },
          requiredCapabilities: ["request-lookup", "deduplicated-accept", "targeted-cancel"],
          outputRoots: [] as string[],
        },
      },
      services: {
        session: {
          baseUrl: "http://127.0.0.1:3284",
          required: true,
          healthPath: "/healthz",
          routes: ["accept", "lookup", "cancel", "ack"].map(route),
          process: { command: t.command, env: t.env },
        },
      },
      previews: {},
      credentialSlots: t.credentialSlots,
      resources: { cpu: "0.5", memory: "512Mi" },
      network: t.network,
      security: { writableMemoryPaths: ["/tmp", "/workspace"] },
      // The Engine keeps a crashed worker's actors connectable for minutes, so the dropped control
      // channel is the first sign of loss. A short grace replaces the workspace soon after.
      lifecycle: { timeouts: { start: "1m", maxAge: "10m", disconnectGrace: "15s" } },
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

// Pi in the actor's sandbox. Its model access is an expiring lease from the policy's issuer.
function piTemplate(digest: string, gateway: { url: string; model: string; policyRef: string }, restricted = false) {
  return serviceTemplate(digest, {
    name: "rivet-pi-sandbox",
    adapter: "pi",
    command: PI_COMMAND,
    env: {
      PI_GATEWAY_URL: gateway.url,
      PI_GATEWAY_MODEL: gateway.model,
      PI_GATEWAY_BEARER_FILE: "credentialSlot:gateway",
    },
    credentialSlots: {
      gateway: {
        policyRef: gateway.policyRef,
        policyVersion: "1",
        binding: "fixed-scope",
        delivery: "workspace-expiring-file",
        maxLeaseSeconds: 600,
      },
    },
    network: restricted
      ? { mode: "restricted", allow: [{ domain: new URL(gateway.url).hostname, ports: [443] }] }
      : { mode: "unrestricted" },
  });
}

// loopbackPorts are host ports every workspace's agent may reach, for a test's stand-in services.
export async function startRivetWorker(
  engine: Awaited<ReturnType<typeof startRivetEngine>>,
  { loopbackPorts = [] as number[] } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "pc-rivet-worker-"));
  await mkdir(join(root, "opt/pocketcoder"), { recursive: true });
  await copyFile(WORKER, join(root, ARTIFACT));
  const bytes = await Bun.file(join(root, ARTIFACT)).bytes();
  const digest = `sha256:${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`;
  function adapter(command: string[], capabilities: string[], environment: string[]) {
    return {
      kind: "service",
      baseUrl: "http://127.0.0.1:3284",
      healthPath: "/healthz",
      digest,
      protocol: "pocketcoder.execution/v1",
      artifact: ARTIFACT,
      capabilities,
      command,
      environment,
    };
  }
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
        // The worker installs a template's pinned packages into each actor's agentOS sandbox.
        capabilities: ["software-packages", "agent-template-content"],
      },
      adapters: {
        session: adapter(ECHO_COMMAND, CAPABILITIES, []),
        // A conversation new to the workspace starts from the controller's history and its last saved files.
        pi: adapter(
          PI_COMMAND,
          [...CAPABILITIES, "history-seed", "recovery-points", "explicit-publication", "immutable-inputs"],
          PI_ENVIRONMENT,
        ),
      },
    }),
  );
  const tokenFile = join(root, "token");
  await writeFile(tokenFile, await engine.workerToken(), { mode: 0o600 });
  const spawn = () =>
    Bun.spawn([process.execPath, "--no-env-file", WORKER], {
      env: {
        ...process.env,
        RIVET_ENDPOINT: engine.endpoint,
        RIVET_NAMESPACE: engine.namespace,
        RIVET_POOL: engine.pool,
        RIVET_TOKEN_FILE: tokenFile,
        POCKETCODER_WORKER_ROOT: root,
        POCKETCODER_WORKER_IMAGE: RIVET_WORKER_IMAGE,
        POCKETCODER_WORKER_LOOPBACK_PORTS: loopbackPorts.join(","),
        // Temporary files land under the root, so closing removes them too.
        TMPDIR: root,
      },
      // An inherited stream would keep a caller's pipe open if the test process dies first.
      stdout: "ignore",
      stderr: "ignore",
    });
  let child = spawn();
  return {
    template: serviceTemplate(digest, {
      name: "rivet-echo",
      adapter: "session",
      command: ECHO_COMMAND,
      env: {},
      credentialSlots: {},
      network: { mode: "unrestricted" },
    }),
    piTemplate: (gateway: { url: string; model: string; policyRef: string }, restricted?: boolean) =>
      piTemplate(digest, gateway, restricted),
    // A crashed worker: its actors stop without draining and the Engine starts them on the new one.
    async restart() {
      child.kill("SIGKILL");
      await child.exited;
      child = spawn();
    },
    // A worker cut off from the network: its connections go quiet but its actors keep their state.
    // Resuming it brings back a stale writer from an older workspace generation.
    pause: () => child.kill("SIGSTOP"),
    resume: () => child.kill("SIGCONT"),
    async close() {
      // The Engine goes away with the test, so the worker need not drain its actors.
      child.kill("SIGKILL");
      await child.exited;
      await rm(root, { recursive: true, force: true });
    },
  };
}
