// Live check for a self-hosted E2B installation. Run it on a Linux host that reaches
// the E2B API and sandbox proxy, and whose address the E2B VMs can reach.
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { NotFoundError, Sandbox } from "e2b";
import { startFakePiGateway } from "../harnesses/pi/fake-gateway";
import { localInputEnvironment } from "../local/input-environment";
import { startLeaseGateway } from "../local/lease-gateway";
import { LOCAL_PI_PRINCIPAL_SCOPES } from "../local/options";
import { imageSessionTemplate } from "../local/session-template";
import { bootstrapExampleOwner, issueExampleAccess } from "./administration";
import { createHarnessWorkspace } from "./contract";
import { responseText } from "./contract-messages";
import { command, flag, freePort, waitFor } from "./local-process";
import { exampleSession } from "./session";

const ROOT = resolve(import.meta.dir, "../..");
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
const runId = randomBytes(4).toString("hex");
const tempDir = await mkdtemp(resolve(tmpdir(), "pocketcoder-e2b-"));
const hostBearer = randomBytes(24).toString("base64url");
const model = startFakePiGateway(hostBearer);
const lease = await startLeaseGateway({ upstreamUrl: `http://127.0.0.1:${model.port}`, upstreamBearer: hostBearer });
let server: ReturnType<typeof Bun.spawn> | undefined;
let workspace: Awaited<ReturnType<typeof createHarnessWorkspace>> | undefined;

async function rivetTemplate() {
  await command(["docker", "pull", "--quiet", image as string], { quiet: true });
  const template = await imageSessionTemplate(image as string, "rivet-pi");
  template.spec.security.writableMemoryPaths = ["/tmp", "/workspace", "/home/agent"];
  const session = template.spec.services.session!.process!;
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
    policyRef: "pi-gateway",
    policyVersion: "1",
    binding: "fixed-scope",
    delivery: "workspace-expiring-file",
    maxLeaseSeconds: 600,
  };
  const directory = resolve(tempDir, "templates");
  await mkdir(directory, { recursive: true });
  const path = resolve(directory, "rivet-pi.json");
  await writeFile(path, JSON.stringify(template, null, 2));
  return { directory, path };
}

async function startController(templateDir: string) {
  const pepper = randomBytes(32).toString("base64url");
  const dataDir = resolve(tempDir, "pc_data");
  const ownerKey = await bootstrapExampleOwner(dataDir, pepper, new Date(Date.now() + 2 * 60 * 60_000));
  const issuerCa = resolve(tempDir, "issuer-ca.pem");
  await writeFile(issuerCa, lease.ca);
  const port = freePort();
  const agentPort = freePort();
  server = Bun.spawn(["bun", "--no-env-file", "packages/server/src/index.ts"], {
    cwd: ROOT,
    env: {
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
      POCKETCODER_E2B_NAMESPACE: `live-check-${runId}`,
    },
    stdout: "inherit",
    stderr: "inherit",
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  await waitFor(
    () =>
      fetch(`${baseUrl}/v1/openapi.json`)
        .then((response) => response.ok)
        .catch(() => false),
    30_000,
    "PocketCoder controller",
  );
  const issuer = await fetch(`${baseUrl}/v1/secrets/pi-gateway`, {
    method: "PUT",
    headers: { authorization: `Bearer ${ownerKey}`, "content-type": "application/json" },
    body: JSON.stringify({ type: "runtime-issuer", value: lease.config }),
  });
  if (!issuer.ok) throw new Error(`Gateway issuer configuration failed: ${await issuer.text()}`);
  const key = await issueExampleAccess(baseUrl, ownerKey, {
    name: `e2b-${runId}`,
    scopes: [...LOCAL_PI_PRINCIPAL_SCOPES],
    templates: ["*"],
    expiresAt: new Date(Date.now() + 60 * 60_000),
  });
  return { baseUrl, key };
}

async function gone(sandboxId: string) {
  try {
    const vm = await Sandbox.getInfo(sandboxId, connection);
    return vm.state !== "running" && vm.state !== "paused";
  } catch (error) {
    if (error instanceof NotFoundError) return true;
    throw error;
  }
}

try {
  const template = await rivetTemplate();
  const build = await command(["bun", "run", "--cwd", "packages/drivers", "template:e2b", template.path], {
    env: { POCKETCODER_E2B_API_URL: apiUrl, POCKETCODER_E2B_API_KEY_FILE: keyFile },
    quiet: true,
  });
  const alias = build.stdout.split("\n").at(-1);
  const { baseUrl, key } = await startController(template.directory);
  workspace = await createHarnessWorkspace({ baseUrl, key, template: "rivet-pi", readyTimeoutMs: 300_000 });
  const { workspaceId } = workspace;
  const pager = Sandbox.list({
    ...connection,
    query: { metadata: { "pocketcoder-workspace-id": workspaceId } },
  });
  const [vm] = await pager.nextItems();
  if (!vm) throw new Error("E2B has no VM for the new workspace");
  const marker = `PC-212-${randomUUID()}`;
  const chat = exampleSession(workspace.request, workspaceId);
  await chat.wait(await chat.send(`Write pc212.txt containing: ${marker}`), 600_000);
  const reply = responseText(await chat.messages(), 0);
  const sandbox = await Sandbox.connect(vm.sandboxId, { ...connection, timeoutMs: 60_000 });
  const file = await sandbox.commands.run("docker exec pocketcoder-workspace cat /workspace/pc212.txt", {
    user: "root",
  });
  if (file.stdout.trim() !== marker) throw new Error(`Agent file has ${JSON.stringify(file.stdout)}`);
  const terminalState = await workspace.cancel();
  await waitFor(() => gone(vm.sandboxId), 120_000, "E2B VM termination");
  const revision = (await command(["git", "rev-parse", "HEAD"], { quiet: true })).stdout;
  console.log(
    JSON.stringify(
      {
        revision,
        template: alias,
        workspaceId,
        sandboxId: vm.sandboxId,
        readyInMs: workspace.readyInMs,
        reply,
        file: file.stdout.trim(),
        terminalState,
        vmTerminated: true,
      },
      null,
      2,
    ),
  );
} catch (error) {
  // The VM is gone after a failure, so its service output survives only in the controller.
  const logs = await workspace
    ?.request(`/v1/workspaces/${workspace.workspaceId}/logs`)
    .then((response) => response.text())
    .catch(() => "");
  if (logs) console.log(`workspace logs: ${logs}`);
  throw error;
} finally {
  server?.kill("SIGTERM");
  await Promise.race([server?.exited, Bun.sleep(5000)]);
  await lease.close();
  model.stop(true);
  await rm(tempDir, { recursive: true, force: true });
}
