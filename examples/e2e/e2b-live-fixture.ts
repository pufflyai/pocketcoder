// Shared setup for live checks against a self-hosted E2B installation. Run them on a
// Linux host that reaches the E2B API and sandbox proxy, and whose address the E2B VMs can reach.
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { type managed, PocketCoderClient } from "@pstdio/pocketcoder-sdk";
import { NotFoundError, Sandbox } from "e2b";
import { ManagedRuntimeConsumer } from "../clients/managed-runtime/consumer";
import { type ChatRequest, startFakePiGateway } from "../harnesses/pi/fake-gateway";
import { localInputEnvironment } from "../local/input-environment";
import { startLeaseGateway } from "../local/lease-gateway";
import { imageSessionTemplate } from "../local/session-template";
import { bootstrapExampleOwner } from "./administration";
import { command, flag, freePort, waitFor } from "./local-process";

const ROOT = resolve(import.meta.dir, "../..");
export const GATEWAY_POLICY = "pi-gateway";

// A consumer client plus helpers that wait for a request to settle.
async function managedClient(baseUrl: string, keyFile: string) {
  const api = new PocketCoderClient({ baseUrl, apiKey: (await Bun.file(keyFile).text()).trim() });
  const consumer = new ManagedRuntimeConsumer(api, { canUse: () => true });
  async function settled(sessionId: string, requestId: string, label: string) {
    let current: managed.Request | undefined;
    await waitFor(
      async () => {
        current = await api.requests.get(sessionId, requestId);
        return current.state === "terminal" && current.collection.state === "settled";
      },
      300_000,
      label,
    );
    return current as managed.Request;
  }
  async function completed(sessionId: string, message: string, label: string, requestId?: string) {
    const accepted = await consumer.ask("user", sessionId, message, { requestId });
    const done = await settled(sessionId, accepted.requestId, label);
    if (done.outcome !== "completed") throw new Error(`${label}: ${JSON.stringify(done)}`);
    return done;
  }
  return { api, consumer, settled, completed };
}

async function readE2bConfig() {
  const image = flag("--image");
  const {
    POCKETCODER_E2B_API_URL: apiUrl,
    POCKETCODER_E2B_SANDBOX_URL: sandboxUrl,
    POCKETCODER_E2B_API_KEY_FILE: keyFile,
    POCKETCODER_E2B_HOST_IP: hostIp,
  } = process.env;
  if (!image?.includes("@sha256:") || !apiUrl || !sandboxUrl || !keyFile || !hostIp)
    throw new Error(
      "Set POCKETCODER_E2B_API_URL, POCKETCODER_E2B_SANDBOX_URL, POCKETCODER_E2B_API_KEY_FILE and POCKETCODER_E2B_HOST_IP, and pass --image <published Rivet image@sha256:...>.",
    );
  const connection = { apiUrl, sandboxUrl, apiKey: (await Bun.file(keyFile).text()).trim() };
  return { image, apiUrl, keyFile, hostIp, connection };
}

// issuerOnHost serves the model lease issuer on the host address, for a controller that runs
// elsewhere, such as in the cluster.
export async function e2bLiveFixture({ issuerOnHost = false } = {}) {
  const { image, apiUrl, keyFile, hostIp, connection } = await readE2bConfig();
  const runId = randomBytes(4).toString("hex");
  const namespace = `live-check-${runId}`;
  const tempDir = await mkdtemp(resolve(tmpdir(), "pocketcoder-e2b-"));
  const dataDir = resolve(tempDir, "pc_data");
  const hostBearer = randomBytes(24).toString("base64url");
  // Every model request, so a check can count how often the agent was asked to act.
  const modelRequests: ChatRequest[] = [];
  const model = startFakePiGateway(hostBearer, (body) => modelRequests.push(body));
  const lease = await startLeaseGateway({
    upstreamUrl: `http://127.0.0.1:${model.port}`,
    upstreamBearer: hostBearer,
    issuerHost: issuerOnHost ? hostIp : undefined,
  });
  let server: ReturnType<typeof Bun.spawn> | undefined;

  // Renders the published Rivet image as a service template whose model access is an expiring lease.
  async function rivetManifest(workloadImage = image as string, name = "rivet-pi", version = "2.0.0") {
    await command(["docker", "pull", "--quiet", workloadImage], { quiet: true });
    const template = await imageSessionTemplate(workloadImage, name, version);
    template.spec.security.writableMemoryPaths = ["/tmp", "/workspace", "/home/agent"];
    const session = template.spec.services.session?.process;
    const message = template.spec.operations.message;
    if (!session || !message) throw new Error("The Rivet image has no session service");
    message.outputRoots = ["/workspace"];
    session.env = {
      HOME: "/home/agent",
      RIVET_AGENT: "pi",
      RIVET_MODEL: "pocketcoder-test",
      RIVET_PI_GATEWAY_URL: `http://${hostIp}:${lease.port}/v1`,
      RIVET_PI_BEARER_FILE: "credentialSlot:gateway",
      RIVET_WORKSPACE: "/workspace",
      POCKETCODER_SESSION_DIRECTORY: "/tmp/pocketcoder-sessions",
    };
    template.spec.credentialSlots.gateway = {
      policyRef: GATEWAY_POLICY,
      policyVersion: "1",
      binding: "fixed-scope",
      delivery: "workspace-expiring-file",
      maxLeaseSeconds: 600,
    };
    return template;
  }

  async function rivetTemplate(customize?: (template: SessionTemplate) => void) {
    const template = await rivetManifest();
    customize?.(template);
    return e2bTemplate(template);
  }

  // Writes a template manifest into the controller's template folder and builds its E2B template.
  async function e2bTemplate(template: { metadata: { name: string } }) {
    const directory = resolve(tempDir, "templates");
    await mkdir(directory, { recursive: true });
    const path = resolve(directory, `${template.metadata.name}.json`);
    await writeFile(path, JSON.stringify(template, null, 2));
    const build = await command(["bun", "run", "--cwd", "packages/drivers", "template:e2b", path], {
      env: { POCKETCODER_E2B_API_URL: apiUrl, POCKETCODER_E2B_API_KEY_FILE: keyFile },
      quiet: true,
    });
    return { directory, alias: build.stdout.split("\n").at(-1), name: template.metadata.name };
  }

  // A restart reuses the data directory, keys and ports, as an operator restarting the process would.
  async function startController(templateDir: string, env: Record<string, string> = {}) {
    const pepper = randomBytes(32).toString("base64url");
    const ownerKey = await bootstrapExampleOwner(dataDir, pepper, new Date(Date.now() + 2 * 60 * 60_000));
    const issuerCa = resolve(tempDir, "issuer-ca.pem");
    await writeFile(issuerCa, lease.ca);
    const port = freePort();
    const agentPort = freePort();
    const controllerEnv = {
      ...process.env,
      ...localInputEnvironment(tempDir),
      POCKETCODER_DIR: dataDir,
      POCKETCODER_AUTH_PEPPER: pepper,
      POCKETCODER_SECRET_KEY: randomBytes(32).toString("base64url"),
      POCKETCODER_ISSUER_CA_FILE: issuerCa,
      POCKETCODER_HOST: "127.0.0.1",
      POCKETCODER_PORT: String(port),
      POCKETCODER_AGENT_HTTP: `0.0.0.0:${agentPort}`,
      POCKETCODER_TEMPLATE_DIR: templateDir,
      POCKETCODER_WORKSPACE_SERVER_URL: `http://${hostIp}:${agentPort}`,
      POCKETCODER_DRIVER: "e2b",
      POCKETCODER_E2B_NAMESPACE: namespace,
      ...env,
    };
    const baseUrl = `http://127.0.0.1:${port}`;
    async function spawn() {
      server = Bun.spawn(["bun", "--no-env-file", "packages/server/src/index.ts"], {
        cwd: ROOT,
        env: controllerEnv,
        stdout: "inherit",
        stderr: "inherit",
      });
      await waitFor(
        () =>
          fetch(`${baseUrl}/v1/openapi.json`)
            .then((response) => response.ok)
            .catch(() => false),
        30_000,
        "PocketCoder controller",
      );
    }
    await spawn();
    return {
      baseUrl,
      ownerKey,
      async restart() {
        server?.kill("SIGTERM");
        await server?.exited;
        await spawn();
      },
    };
  }

  // Runs a shell script in the workspace container that the driver runs inside a VM.
  async function exec(sandboxId: string, script: string) {
    const vm = await Sandbox.connect(sandboxId, connection);
    const result = await vm.commands.run(`docker exec pocketcoder-workspace sh -c ${JSON.stringify(script)}`, {
      user: "root",
    });
    return result.stdout;
  }

  async function ownedVms() {
    const pager = Sandbox.list({ ...connection, query: { metadata: { "pocketcoder-installation": namespace } } });
    const found = [];
    while (pager.hasNext) found.push(...(await pager.nextItems()));
    return found.filter((vm) => vm.metadata["pocketcoder-installation"] === namespace);
  }

  return {
    connection,
    guestFiles: (sandboxId: string) => guestFiles(connection, sandboxId),
    gatewayAccepts: (credential: string) => gatewayAccepts(lease.url, credential),
    runId,
    namespace,
    tempDir,
    lease,
    modelRequests,
    consumerPrincipals: (
      templateName: string,
      names = ["consumer"],
      revoke = false,
      profile: Partial<managed.ProfileConfig> = {},
    ) => writePrincipals(tempDir, lease, templateName, { names, revoke, profile, scopes: [] }),
    image: image as string,
    rivetManifest,
    rivetTemplate,
    e2bTemplate,
    startController,
    managedClient,
    exec,
    readFile: (sandboxId: string, path: string) => exec(sandboxId, `cat ${path}`),
    async kill(sandboxId: string) {
      await Sandbox.kill(sandboxId, connection);
    },
    // The session recovery archives the controller keeps on its own disk.
    async recoveryArchives() {
      const folder = resolve(dataDir, "recovery", "recovery-points");
      const names = await readdir(folder).catch(() => []);
      return Promise.all(names.map((name) => readFile(resolve(folder, name))));
    },
    // Every model credential this check handed out, including the host's upstream bearer.
    secrets: () => [hostBearer, ...lease.credentials()],
    // Running VMs of this check's controller only; other workloads on the E2B team are untouched.
    async vms() {
      return (await ownedVms()).filter((vm) => vm.state === "running");
    },
    async destroyOwnedVms() {
      await Promise.all((await ownedVms()).map((vm) => Sandbox.kill(vm.sandboxId, connection)));
    },
    async gone(sandboxId: string) {
      try {
        const vm = await Sandbox.getInfo(sandboxId, connection);
        return vm.state !== "running" && vm.state !== "paused";
      } catch (error) {
        if (error instanceof NotFoundError) return true;
        throw error;
      }
    },
    async revision() {
      return (await command(["git", "rev-parse", "HEAD"], { quiet: true })).stdout;
    },
    async close({ keepVms = false } = {}) {
      server?.kill("SIGTERM");
      await Promise.race([server?.exited, Bun.sleep(5000)]);
      try {
        const pager = Sandbox.list({ ...connection, query: { metadata: { "pocketcoder-installation": namespace } } });
        while (pager.hasNext) {
          for (const vm of await pager.nextItems()) {
            if (keepVms) console.error(`Retained E2B VM ${vm.sandboxId} for inspection until its deadline.`);
            else await Sandbox.kill(vm.sandboxId, connection).catch(() => {});
          }
        }
      } finally {
        model.stop(true);
        await Promise.all([lease.close(), rm(tempDir, { recursive: true, force: true })]);
      }
    },
  };
}

type SessionTemplate = Awaited<ReturnType<typeof imageSessionTemplate>>;
type E2BConnection = { apiUrl: string; sandboxUrl: string; apiKey: string };

// Everything a guest could keep a credential in: the VM's PocketCoder data, the workspace
// container's writable paths, and its configuration including the environment.
async function guestFiles(connection: E2BConnection, sandboxId: string) {
  const vm = await Sandbox.connect(sandboxId, connection);
  const files = ["/root/vm.tar", "/root/workspace.tar", "/root/inspect.json"];
  await vm.commands.run(
    "tar -cf /root/vm.tar /var/lib/pocketcoder; docker exec pocketcoder-workspace tar -cf - /tmp /workspace /home/agent > /root/workspace.tar; docker inspect pocketcoder-workspace > /root/inspect.json; true",
    { user: "root" },
  );
  const parts = await Promise.all(files.map((file) => vm.files.read(file, { format: "bytes", user: "root" })));
  await vm.commands.run(`rm -f ${files.join(" ")}`, { user: "root" });
  return Buffer.concat(parts);
}

// Whether the model gateway still accepts a leased credential.
async function gatewayAccepts(gateway: string, credential: string) {
  const response = await fetch(`${gateway}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "pocketcoder-test", messages: [{ role: "user", content: "ping" }] }),
  });
  await response.body?.cancel();
  return response.status !== 401;
}

type Lease = Awaited<ReturnType<typeof startLeaseGateway>>;

// One consumer principal per name, each with its own key file. "chat" shares one VM per owner
// between two sessions unless profile overrides it. With revoke, the issuer revokes a lost
// generation's model leases. scopes adds to the session scopes.
export async function writePrincipals(
  tempDir: string,
  lease: Lease,
  templateName: string,
  {
    names,
    revoke,
    profile,
    scopes,
  }: { names: string[]; revoke: boolean; profile: Partial<managed.ProfileConfig>; scopes: string[] },
) {
  const tokenFile = resolve(tempDir, "issuer.token");
  const principalsFile = resolve(tempDir, "principals.json");
  await writeFile(tokenFile, lease.config.authorization.replace(/^Bearer /, ""));
  const keyFiles = Object.fromEntries(names.map((name) => [name, resolve(tempDir, `${name}.token`)]));
  const principals = names.map((name) => ({
    name,
    scopes: ["sessions:read", "sessions:write", ...scopes],
    templates: [templateName],
    key: { target: { kind: "file", path: keyFiles[name] } },
    issuers: {
      [GATEWAY_POLICY]: { url: lease.config.url, tokenFile, policy: lease.config.policy, revoke },
    },
    profiles: {
      chat: {
        template: templateName,
        issuer: GATEWAY_POLICY,
        placement: "shared",
        limits: { workspacesPerOwner: 1, sessionsPerWorkspace: 2 },
        ...profile,
      },
    },
  }));
  await writeFile(principalsFile, JSON.stringify({ principals }));
  return { keyFile: keyFiles[names[0] as string] as string, keyFiles, principalsFile };
}
