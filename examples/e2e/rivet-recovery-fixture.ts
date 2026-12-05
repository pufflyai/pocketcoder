// Live setup for the Rivet recovery checks (PC-224): a real Rivet Engine, PocketCoder workers,
// PostgreSQL, the lease issuer and gateway, and the deterministic model. It needs Docker only; no
// model key and no E2B. Every token and password here is made for this run and dies with it.
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateDatabase, postgresSqlClient } from "@pstdio/pocketcoder-db";
import { RivetDriver } from "@pstdio/pocketcoder-drivers";
import { startRivetEngine, startRivetWorker } from "@pstdio/pocketcoder-drivers/testing";
import { type managed, PocketCoderClient } from "@pstdio/pocketcoder-sdk";
import { loadConfig } from "@pstdio/pocketcoder-server/config";
import { startPocketCoderServer } from "@pstdio/pocketcoder-server/lifecycle";
import { SQL } from "bun";
import { ManagedRuntimeConsumer } from "../clients/managed-runtime/consumer";
import { type ChatRequest, heldTurns, startFakePiGateway } from "../harnesses/pi/fake-gateway";
import { startLeaseGateway } from "../local/lease-gateway";
import { command, freePort, waitFor } from "./local-process";

const POLICY = "model-gateway";
const SCHEMA = "pocketcoder";

// A disposable PostgreSQL server. dump and restore stand in for the operator's database backups.
async function startPostgres() {
  const name = `pc-recovery-pg-${randomBytes(4).toString("hex")}`;
  const password = randomBytes(18).toString("hex");
  // The password reaches `docker run` through the environment, never the command line.
  const env = { POSTGRES_PASSWORD: password };
  const run = ["docker", "run", "--detach", "--name", name, "--env", "POSTGRES_PASSWORD"];
  await command([...run, "--publish", "127.0.0.1::5432", "postgres:18-alpine"], { env, quiet: true });
  const port = (await command(["docker", "port", name, "5432/tcp"], { quiet: true })).stdout.split(":").at(-1);
  const server = `postgres://postgres:${password}@127.0.0.1:${port}`;
  // initdb restarts the server once; the TCP listener only opens on the final start.
  await waitFor(
    async () =>
      (await command(["docker", "exec", name, "pg_isready", "-h", "127.0.0.1"], { quiet: true }).catch(() => null)) !==
      null,
    60_000,
    "PostgreSQL",
  );
  const root = new SQL(`${server}/postgres`, { max: 1 });
  await root.unsafe("CREATE DATABASE pocketcoder");
  await root.end();
  const url = `${server}/pocketcoder`;
  const sql = new SQL(url, { max: 1 });
  await migrateDatabase(postgresSqlClient(sql), undefined, SCHEMA);
  await sql.end();
  const exec = (args: string[]) => command(["docker", "exec", name, ...args], { quiet: true });
  return {
    url,
    // A consistent copy of the database now, kept inside the container.
    dump: () => exec(["pg_dump", "-U", "postgres", "-Fc", "-f", "/tmp/backup.dump", "pocketcoder"]),
    // Replaces the database with the copy. The controller must be stopped.
    async restore() {
      await exec(["psql", "-U", "postgres", "-c", "DROP DATABASE pocketcoder WITH (FORCE)"]);
      await exec(["psql", "-U", "postgres", "-c", "CREATE DATABASE pocketcoder"]);
      await exec(["pg_restore", "-U", "postgres", "-d", "pocketcoder", "/tmp/backup.dump"]);
    },
    close: () => command(["docker", "rm", "--force", name], { quiet: true }).catch(() => {}),
  };
}

// One consumer principal. "chat" keeps a shared workspace until its sessions leave; "warm" releases
// it after idleSeconds without turns. The issuer revokes a session's older lease generations.
function principals(root: string, template: string, lease: Awaited<ReturnType<typeof startLeaseGateway>>) {
  const profile = {
    template,
    issuer: POLICY,
    placement: "shared",
    limits: { workspacesPerOwner: 1, sessionsPerWorkspace: 2 },
  };
  return {
    principals: [
      {
        name: "consumer",
        scopes: ["sessions:read", "sessions:write"],
        templates: [template],
        key: { target: { kind: "file", path: join(root, "consumer.token") } },
        issuers: {
          [POLICY]: {
            url: lease.config.url,
            tokenFile: join(root, "issuer.token"),
            policy: lease.config.policy,
            revoke: true,
          },
        },
        profiles: { chat: profile, warm: { ...profile, idleSeconds: 20 } },
      },
    ],
  };
}

export async function rivetRecoveryFixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pc-rivet-recovery-")));
  const upstreamBearer = randomUUID();
  const modelRequests: ChatRequest[] = [];
  const model = startFakePiGateway(upstreamBearer, (body) => modelRequests.push(body));
  const lease = await startLeaseGateway({ upstreamUrl: `http://127.0.0.1:${model.port}`, upstreamBearer });
  const engine = await startRivetEngine();
  const postgres = await startPostgres();
  const workers = [await startRivetWorker(engine)];
  const template = workers[0]?.piTemplate({ url: `${lease.url}/v1`, model: "fixture", policyRef: POLICY });
  if (!template) throw new Error("No worker");
  await mkdir(join(root, "templates"));
  await writeFile(join(root, "templates", `${template.metadata.name}.json`), JSON.stringify(template));
  await writeFile(join(root, "issuer.token"), lease.config.authorization.replace(/^Bearer /, ""), { mode: 0o600 });
  await writeFile(join(root, "principals.json"), JSON.stringify(principals(root, template.metadata.name, lease)));
  // Only the controller reads the Rivet client token and the issuer's CA.
  const token = await engine.clientToken(3600);
  await writeFile(join(root, "rivet.token"), token, { mode: 0o600 });
  await writeFile(join(root, "issuer-ca.pem"), lease.ca);
  const port = freePort();
  const agentPort = freePort();
  const env = {
    POCKETCODER_DIR: join(root, "data"),
    POCKETCODER_DATABASE_URL: postgres.url,
    POCKETCODER_JOURNAL_DIR: join(root, "journal"),
    POCKETCODER_AUTH_PEPPER: randomBytes(32).toString("base64url"),
    POCKETCODER_HTTP: `127.0.0.1:${port}`,
    POCKETCODER_AGENT_HTTP: `127.0.0.1:${agentPort}`,
    POCKETCODER_WORKSPACE_SERVER_URL: `http://127.0.0.1:${agentPort}`,
    POCKETCODER_WORKLOAD_LIMITS: JSON.stringify(template.spec.limits),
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
  const startController = async () => {
    server = await startPocketCoderServer(loadConfig(env), { log: (line) => logs.push(line) });
  };
  await startController();
  const api = new PocketCoderClient({
    baseUrl: `http://127.0.0.1:${port}`,
    apiKey: (await Bun.file(join(root, "consumer.token")).text()).trim(),
  });
  const consumer = new ManagedRuntimeConsumer(api, { canUse: () => true });
  // The provider's own inventory, read with the controller's client token.
  const inventory = new RivetDriver({ ...engine, token: () => token });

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
  // Runs one turn and returns its final response; the turn must complete.
  async function reply(sessionId: string, message: string, label: string) {
    const { requestId } = await consumer.ask("user", sessionId, message);
    const done = await settled(sessionId, requestId, label);
    if (done.outcome !== "completed") throw new Error(`${label}: ${JSON.stringify(done)}`);
    return done.finalResponse;
  }

  return {
    // How many held turns reached the model after their write ran.
    held: () => heldTurns(modelRequests),
    lease,
    postgres,
    api,
    consumer,
    settled,
    reply,
    workers,
    addWorker: async () => {
      const worker = await startRivetWorker(engine);
      workers.push(worker);
      return worker;
    },
    actors: async () => (await inventory.list()).map((actor) => actor.ref.id),
    // Live actors and the workspace each belongs to.
    inventory: async () =>
      (await inventory.list()).map((actor) => ({ id: actor.ref.id, workspaceId: actor.workspaceId })),
    startController,
    stopController: () => server?.stop(),
    // The session recovery archives the controller keeps in its data folder.
    archives: async () => readdir(join(root, "data", "recovery", "recovery-points")).catch(() => [] as string[]),
    // Whether the model gateway still accepts a leased credential.
    async gatewayAccepts(credential: string) {
      const response = await fetch(`${lease.url}/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "fixture", messages: [{ role: "user", content: "ping" }] }),
      });
      await response.body?.cancel();
      return response.status !== 401;
    },
    logs: () => logs.filter((line) => !line.includes("request.completed")).slice(-80),
    async close() {
      await server?.stop();
      for (const worker of workers) await worker.close();
      await engine.close();
      await postgres.close();
      await lease.close();
      await model.stop(true);
      await rm(root, { recursive: true, force: true });
    },
  };
}
export type RivetRecoveryFixture = Awaited<ReturnType<typeof rivetRecoveryFixture>>;
