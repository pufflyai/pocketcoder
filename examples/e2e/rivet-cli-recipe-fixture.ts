// Live setup for the Rivet CLI recipe check (PC-226): a real Rivet Engine and PocketCoder worker,
// the deterministic model behind the lease gateway, and a stand-in consumer delegator with the API
// its CLI calls. Two revisions of one template pin two builds of the stand-in CLI. It needs Docker
// only. Every token here is made for this run, expires, and dies with it.
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RivetDriver } from "@pstdio/pocketcoder-drivers";
import { startRivetEngine, startRivetWorker } from "@pstdio/pocketcoder-drivers/testing";
import { PocketCoderClient } from "@pstdio/pocketcoder-sdk";
import { loadConfig } from "@pstdio/pocketcoder-server/config";
import { startPocketCoderServer } from "@pstdio/pocketcoder-server/lifecycle";
import { privateGitFixture } from "@pstdio/pocketcoder-server/testing/git";
import { type ChatRequest, startFakePiGateway } from "../harnesses/pi/fake-gateway";
import { CLI_SLOT, startCliDelegator } from "../local/cli-delegator";
import { startLeaseGateway } from "../local/lease-gateway";
import { buildStandInPackage, STAND_IN_PACKAGE } from "../local/stand-in-package";
import { bootstrapExampleOwner } from "./administration";
import { freePort } from "./local-process";

export const TEMPLATE = "cli-recipe";
const ISSUER = "consumer-delegator";
const MODEL_SLOT = "model-gateway";
// The delegator's CLI tokens last this long; the worker renews them at half-life.
export const CLI_TOKEN_SECONDS = 60;

type Package = Awaited<ReturnType<typeof buildStandInPackage>>;
type Worker = Awaited<ReturnType<typeof startRivetWorker>>;

// A package mirror on this machine's loopback, as a template owner's mirror would serve them.
function serveMirror(packages: readonly Package[]) {
  const path = (pkg: Package) => `/${STAND_IN_PACKAGE}-${pkg.version}.aospkg`;
  const files = new Map(packages.map((pkg) => [path(pkg), pkg.bytes]));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      const bytes = files.get(new URL(request.url).pathname);
      return bytes ? new Response(bytes) : new Response(null, { status: 404 });
    },
  });
  return { url: (pkg: Package) => `http://127.0.0.1:${server.port}${path(pkg)}`, close: () => server.stop(true) };
}

// One revision of the recipe: Pi with its model slot, plus the CLI pinned by version and digest,
// with its API address and its own expiring token slot in the agent's shell.
function recipe(worker: Worker, model: string, pkg: Package, url: string, apiUrl: string) {
  const base = worker.piTemplate({ url: model, model: "fixture", policyRef: MODEL_SLOT });
  return {
    ...base,
    metadata: { name: TEMPLATE, description: `Pi with the stand-in CLI ${pkg.version}` },
    spec: {
      ...base.spec,
      version: pkg.version,
      credentialSlots: {
        ...base.spec.credentialSlots,
        cli: {
          policyRef: CLI_SLOT,
          policyVersion: "1",
          binding: "fixed-scope",
          delivery: "workspace-expiring-file",
          maxLeaseSeconds: 300,
        },
      },
      packages: {
        cli: {
          name: STAND_IN_PACKAGE,
          version: pkg.version,
          url,
          digest: pkg.digest,
          commands: ["stand-in"],
          env: { STAND_IN_API_URL: apiUrl, STAND_IN_TOKEN_FILE: "credentialSlot:cli" },
        },
      },
    },
  };
}

// Two tenants. Each profile's issuer is the delegator, which mints every slot of a chat and revokes
// a chat's older generations. "cli" follows 2.0.0, "cli-v1" stays on 1.0.0, and "cli-warm" releases
// its workspace after 20 idle seconds so its next turn wakes a new generation.
function principals(root: string, delegator: Awaited<ReturnType<typeof startCliDelegator>>) {
  const profile = {
    template: TEMPLATE,
    templateVersion: "2.0.0",
    issuer: ISSUER,
    placement: "shared",
    limits: { workspacesPerOwner: 1, sessionsPerWorkspace: 6 },
  };
  return {
    principals: ["consumer", "other"].map((name) => ({
      name,
      scopes: ["sessions:read", "sessions:write", "templates:read", "workspaces:read"],
      templates: [TEMPLATE],
      key: { target: { kind: "file", path: join(root, `${name}.token`) } },
      issuers: {
        [ISSUER]: {
          url: delegator.config.url,
          tokenFile: join(root, "issuer.token"),
          policy: delegator.config.policy,
          revoke: true,
        },
      },
      profiles: {
        cli: profile,
        "cli-v1": { ...profile, templateVersion: "1.0.0" },
        "cli-warm": { ...profile, idleSeconds: 20 },
      },
    })),
  };
}

export async function cliRecipeFixture({ pinnedGit = false } = {}) {
  await using startup = new AsyncDisposableStack();
  const root = await realpath(await mkdtemp(join(tmpdir(), "pc-cli-recipe-")));
  startup.defer(() => rm(root, { recursive: true, force: true }));
  const upstreamBearer = randomUUID();
  const modelRequests: ChatRequest[] = [];
  const model = startFakePiGateway(upstreamBearer, (body) => modelRequests.push(body));
  startup.defer(() => model.stop(true));
  const lease = await startLeaseGateway({ upstreamUrl: `http://127.0.0.1:${model.port}`, upstreamBearer });
  startup.defer(() => lease.close());
  const delegator = await startCliDelegator(lease, { ttlSeconds: CLI_TOKEN_SECONDS });
  startup.defer(() => delegator.close());
  const packages = [await buildStandInPackage("1.0.0"), await buildStandInPackage("2.0.0")] as const;
  const mirror = serveMirror(packages);
  startup.defer(() => mirror.close());
  const engine = await startRivetEngine();
  startup.defer(() => engine.close());
  // The worker lets agents reach the stand-in API on its loopback; a real API is a public host.
  const worker = await startRivetWorker(engine, {
    loopbackPorts: [delegator.apiPort],
    image: process.env.POCKETCODER_RIVET_CONFORMANCE_IMAGE,
  });
  startup.defer(() => worker.close());
  await mkdir(join(root, "templates"));
  const [older, newer] = packages.map((pkg) =>
    recipe(worker, `${lease.url}/v1`, pkg, mirror.url(pkg), delegator.apiUrl),
  );
  if (!older || !newer) throw new Error("Missing recipe revisions");
  const recipePath = "recipe.json";
  const gitFile = (manifest: typeof older) => ({ [recipePath]: JSON.stringify({ provider: "rivet", manifest }) });
  let git: Awaited<ReturnType<typeof privateGitFixture>> | undefined;
  await writeFile(join(root, "issuer.token"), delegator.config.authorization.replace(/^Bearer /, ""), { mode: 0o600 });
  await writeFile(join(root, "principals.json"), JSON.stringify(principals(root, delegator)));
  // Only the controller reads the Rivet client token and the delegator's CA.
  const token = await engine.clientToken(3600);
  await writeFile(join(root, "rivet.token"), token, { mode: 0o600 });
  await writeFile(join(root, "issuer-ca.pem"), delegator.ca);
  const port = freePort();
  const agentPort = freePort();
  const limits = worker.piTemplate({ url: lease.url, model: "fixture", policyRef: MODEL_SLOT }).spec.limits;
  const env = {
    POCKETCODER_DIR: join(root, "data"),
    POCKETCODER_AUTH_PEPPER: randomBytes(32).toString("base64url"),
    POCKETCODER_HTTP: `127.0.0.1:${port}`,
    POCKETCODER_AGENT_HTTP: `127.0.0.1:${agentPort}`,
    POCKETCODER_WORKSPACE_SERVER_URL: `http://127.0.0.1:${agentPort}`,
    POCKETCODER_WORKLOAD_LIMITS: JSON.stringify(limits),
    POCKETCODER_TEMPLATE_DIR: join(root, "templates"),
    POCKETCODER_PRINCIPALS_FILE: join(root, "principals.json"),
    POCKETCODER_ISSUER_CA_FILE: join(root, "issuer-ca.pem"),
    POCKETCODER_DRIVER: "rivet",
    POCKETCODER_RIVET_ENDPOINT: engine.endpoint,
    POCKETCODER_RIVET_NAMESPACE: engine.namespace,
    POCKETCODER_RIVET_POOL: engine.pool,
    POCKETCODER_RIVET_TOKEN_FILE: join(root, "rivet.token"),
  };
  const logs: string[] = [];
  let server: Awaited<ReturnType<typeof startPocketCoderServer>> | undefined;
  const startController = async (includePrincipals = true) => {
    const config = loadConfig({
      ...env,
      POCKETCODER_PRINCIPALS_FILE: includePrincipals ? env.POCKETCODER_PRINCIPALS_FILE : undefined,
      POCKETCODER_TEMPLATE_GIT_REPOSITORIES: git?.url,
    });
    server = await startPocketCoderServer(config, { log: (line) => logs.push(line) });
  };
  if (pinnedGit) {
    git = await privateGitFixture("127.0.0.1", gitFile(older));
    startup.defer(() => git?.close());
    git.authorize(() => true);
  }
  startup.defer(() => server?.stop());
  if (git) {
    const owner = await bootstrapExampleOwner(
      env.POCKETCODER_DIR,
      env.POCKETCODER_AUTH_PEPPER,
      new Date(Date.now() + 600_000),
    );
    await startController(false);
    const client = new PocketCoderClient({ baseUrl: `http://127.0.0.1:${port}`, apiKey: owner });
    for (const revision of [git.commit, await git.revise(gitFile(newer))])
      await client.templates.publishGit({ url: git.url, revision, path: recipePath });
    // Managed profiles resolve their template versions as the controller starts.
    await server?.stop();
  } else {
    for (const template of [older, newer])
      await writeFile(join(root, "templates", `${TEMPLATE}-${template.spec.version}.json`), JSON.stringify(template));
  }
  await startController();
  // The provider's own inventory, read with the controller's client token.
  const inventory = new RivetDriver({ ...engine, token: () => token });

  // Every file the controller wrote, to prove no CLI token was persisted.
  async function controllerFiles() {
    const files = await readdir(join(root, "data"), { recursive: true, withFileTypes: true });
    return Promise.all(
      files.filter((file) => file.isFile()).map((file) => readFile(join(file.parentPath, file.name)).catch(() => "")),
    );
  }

  const cleanup = startup.move();
  return {
    check: {
      url: `http://127.0.0.1:${port}`,
      keyFile: join(root, "consumer.token"),
      otherKeyFile: join(root, "other.token"),
      template: TEMPLATE,
      gitRecipes: pinnedGit,
    },
    packages,
    pinnedGit,
    delegator,
    lease,
    modelRequests,
    startController,
    stopController: () => server?.stop(),
    actors: async () => (await inventory.list()).map((actor) => ({ id: actor.ref.id, workspaceId: actor.workspaceId })),
    controllerFiles,
    logs: () => logs.filter((line) => !line.includes("request.completed")).slice(-80),
    close: () => cleanup.disposeAsync(),
  };
}
export type CliRecipeFixture = Awaited<ReturnType<typeof cliRecipeFixture>>;
