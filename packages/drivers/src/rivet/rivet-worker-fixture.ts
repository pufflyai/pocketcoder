// Runs the PocketCoder Rivet worker against a test Engine. Source tests use a temporary descriptor;
// candidate image tests use the descriptor built into the image.
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { startRivetEngine } from "./rivet-engine-fixture";

const WORKER = resolve(import.meta.dir, "../../../rivet-worker/src/worker.ts");
const ARTIFACT = "/opt/pocketcoder/packages/rivet-worker/src/worker.ts";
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
function serviceTemplate(image: string, digest: string, t: ServiceTemplate) {
  return {
    apiVersion: "pocketcoder.dev/v1",
    kind: "Template",
    metadata: { name: t.name },
    spec: {
      version: "1.0.0",
      image,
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
function piTemplate(
  image: string,
  digest: string,
  gateway: { url: string; model: string; policyRef: string },
  restricted = false,
) {
  return serviceTemplate(image, digest, {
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

function inspectWorkerImage(image: string) {
  const inspected = Bun.spawnSync(["docker", "image", "inspect", "--format", "{{.Id}}", image]);
  if (inspected.exitCode) throw new Error(`Rivet worker image is unavailable: ${image}`);
  const id = inspected.stdout.toString().trim();
  const descriptor = Bun.spawnSync([
    "docker",
    "run",
    "--rm",
    "--network",
    "none",
    "--entrypoint",
    "bun",
    id,
    "-e",
    'console.log(await Bun.file("/opt/pocketcoder/workload.json").text())',
  ]);
  if (descriptor.exitCode) throw new Error(`Cannot read the installed Rivet worker descriptor: ${descriptor.stderr}`);
  const { runtime } = JSON.parse(descriptor.stdout.toString()) as { runtime: { digest: string } };
  return { id, reference: `example.invalid/pocketcoder-rivet-worker@${id}`, digest: runtime.digest };
}

async function installSourceDescriptor(root: string) {
  await mkdir(dirname(join(root, ARTIFACT)), { recursive: true });
  await copyFile(WORKER, join(root, ARTIFACT));
  const bytes = await Bun.file(join(root, ARTIFACT)).bytes();
  const sourceDigest = `sha256:${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`;
  function adapter(command: string[], capabilities: string[], environment: string[]) {
    return {
      kind: "service",
      baseUrl: "http://127.0.0.1:3284",
      healthPath: "/healthz",
      digest: sourceDigest,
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
        digest: sourceDigest,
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
  return sourceDigest;
}

function healthPort() {
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
  const port = reservation.port;
  reservation.stop(true);
  return port;
}

async function waitForWorkerHealth(port: number) {
  const url = `http://127.0.0.1:${port}`;
  for (const deadline = Date.now() + 30_000; Date.now() < deadline; await Bun.sleep(200)) {
    const health = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1000) }).catch(() => undefined);
    if (!health?.ok) continue;
    await health.body?.cancel();
    const metrics = await fetch(`${url}/metrics`, { signal: AbortSignal.timeout(1000) });
    if (!metrics.ok || !(await metrics.text()).trim()) throw new Error("Rivet worker metrics are unavailable");
    return;
  }
  throw new Error("The packaged Rivet worker did not report ready after registering with the Engine");
}

// loopbackPorts are host ports every workspace's agent may reach, for a test's stand-in services.
export async function startRivetWorker(
  engine: Awaited<ReturnType<typeof startRivetEngine>>,
  { loopbackPorts = [] as number[], image }: { loopbackPorts?: number[]; image?: string } = {},
) {
  const packaged = image ? inspectWorkerImage(image) : undefined;
  const root = await mkdtemp(join(tmpdir(), "pc-rivet-worker-"));
  const digest = packaged?.digest ?? (await installSourceDescriptor(root));
  const tokenFile = join(root, "token");
  const port = packaged ? healthPort() : undefined;
  await writeFile(tokenFile, await engine.workerToken(), { mode: 0o600 });
  const container = basename(root);
  const imageRef = packaged?.reference ?? RIVET_WORKER_IMAGE;
  const workerEnv = {
    RIVET_ENDPOINT: engine.endpoint,
    RIVET_NAMESPACE: engine.namespace,
    RIVET_POOL: engine.pool,
    POCKETCODER_WORKER_IMAGE: imageRef,
    POCKETCODER_WORKER_LOOPBACK_PORTS: loopbackPorts.join(","),
    ...(port ? { WORKER_HTTP_PORT: String(port) } : {}),
  };
  const spawn = () => {
    if (packaged) {
      return Bun.spawn(
        [
          "docker",
          "run",
          "--rm",
          "--name",
          container,
          "--network",
          "host",
          "--read-only",
          "--tmpfs",
          "/tmp:rw,nosuid,nodev",
          "--cap-drop",
          "ALL",
          "--security-opt",
          "no-new-privileges",
          "--user",
          `${process.getuid?.()}:${process.getgid?.()}`,
          "--mount",
          `type=bind,src=${tokenFile},dst=/run/secrets/rivet/token,readonly`,
          ...Object.keys(workerEnv).flatMap((key) => ["--env", key]),
          packaged.id,
        ],
        { env: { ...process.env, ...workerEnv }, stdout: "ignore", stderr: "inherit" },
      );
    }
    return Bun.spawn([process.execPath, "--no-env-file", WORKER], {
      env: { ...process.env, ...workerEnv, RIVET_TOKEN_FILE: tokenFile, POCKETCODER_WORKER_ROOT: root, TMPDIR: root },
      // An inherited stream would keep a caller's pipe open if the test process dies first.
      stdout: "ignore",
      stderr: "ignore",
    });
  };
  let child = spawn();
  async function stop() {
    if (image) {
      const stopped = Bun.spawn(["docker", "rm", "--force", container], { stdout: "ignore", stderr: "ignore" });
      await stopped.exited;
    }
    child.kill("SIGKILL");
    await child.exited;
  }
  if (port) {
    await waitForWorkerHealth(port).catch(async (error) => {
      await stop();
      await rm(root, { recursive: true, force: true });
      throw error;
    });
  }
  async function setPaused(paused: boolean) {
    if (!packaged) {
      child.kill(paused ? "SIGSTOP" : "SIGCONT");
      return;
    }
    const action = paused ? "pause" : "unpause";
    const result = Bun.spawn(["docker", action, container], { stdout: "ignore", stderr: "inherit" });
    if ((await result.exited) !== 0) throw new Error(`Could not ${action} the packaged Rivet worker`);
  }
  return {
    template: serviceTemplate(imageRef, digest, {
      name: "rivet-echo",
      adapter: "session",
      command: ECHO_COMMAND,
      env: {},
      credentialSlots: {},
      network: { mode: "unrestricted" },
    }),
    piTemplate: (gateway: { url: string; model: string; policyRef: string }, restricted?: boolean) =>
      piTemplate(imageRef, digest, gateway, restricted),
    // A crashed worker: its actors stop without draining and the Engine starts them on the new one.
    async restart() {
      await stop();
      child = spawn();
      if (port) await waitForWorkerHealth(port);
    },
    // A worker cut off from the network: its connections go quiet but its actors keep their state.
    // Resuming it brings back a stale writer from an older workspace generation.
    pause: () => setPaused(true),
    resume: () => setPaused(false),
    async close() {
      // The Engine goes away with the test, so the worker need not drain its actors.
      await stop();
      await rm(root, { recursive: true, force: true });
    },
  };
}
