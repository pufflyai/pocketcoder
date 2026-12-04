// A disposable Rivet Engine in Docker for tests, with the PC-222 smoke storage settings.
// The admin token stays in this process; tests get scoped, short-lived client tokens.
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const ENGINE_IMAGE =
  "rivetdev/engine:3.1.2@sha256:e5f7f49edd099f2d1846801cda356ee9c97cad65d68e5e347a314a042fbb632d";
const CONFIG = resolve(import.meta.dir, "../../../../deploy/rivet/smoke/engine.json");

export const dockerAvailable = Bun.spawnSync(["docker", "info"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;

// env passes the admin token to `docker run` without putting it on the command line.
async function docker(args: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`docker ${args[0]} failed: ${stderr.trim()}`);
  return stdout.trim();
}

export async function startRivetEngine() {
  const directory = await mkdtemp(join(tmpdir(), "pc-rivet-engine-"));
  await mkdir(join(directory, "log"));
  await mkdir(join(directory, "objects"));
  const admin = randomBytes(24).toString("hex");
  const name = `pc-rivet-engine-${randomBytes(4).toString("hex")}`;
  await docker(
    [
      "run",
      "--detach",
      "--name",
      name,
      // Running as this user keeps the Engine's files removable after the test.
      "--user",
      `${process.getuid?.()}:${process.getgid?.()}`,
      "--publish",
      "127.0.0.1::6420",
      "--env",
      "RIVET__AUTH__ADMIN_TOKEN",
      "--volume",
      `${CONFIG}:/etc/rivet/engine.json:ro`,
      "--volume",
      `${directory}:/data`,
      ENGINE_IMAGE,
      "--config",
      "/etc/rivet",
    ],
    { RIVET__AUTH__ADMIN_TOKEN: admin },
  ).catch(async (error) => {
    await rm(directory, { recursive: true, force: true });
    throw error;
  });
  const port = (await docker(["port", name, "6420/tcp"])).split(":").at(-1);
  const endpoint = `http://127.0.0.1:${port}`;
  const call = (path: string, init: RequestInit = {}) =>
    fetch(`${endpoint}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
    });
  // Storage answers "overloaded" for a few seconds after the listener is up.
  const deadline = Date.now() + 60_000;
  while ((await call("/actors?namespace=default&name=probe").catch(() => null))?.status !== 200) {
    if (Date.now() > deadline) throw new Error(`Rivet Engine did not start: ${await docker(["logs", name])}`);
    await Bun.sleep(250);
  }
  const pool = await call("/pools/default?namespace=default", {
    method: "PUT",
    body: JSON.stringify({ actor_eviction_delay: 5, actor_eviction_period: 60, actor_eviction_rate: 1 }),
  });
  if (!pool.ok) throw new Error(`Rivet pool setup failed: ${pool.status} ${await pool.text()}`);

  async function token(seconds: number, grants: unknown[]) {
    const response = await call("/auth/tokens", {
      method: "POST",
      body: JSON.stringify({
        namespace: "default",
        duration: seconds,
        grants: [
          ...grants,
          { resource: "actor", target: "any", operations: ["create", "read", "update", "delete", "list"] },
          { resource: "actor_gateway", target: "any", operations: ["create", "read"] },
        ],
      }),
    });
    if (!response.ok) throw new Error(`Rivet token failed: ${response.status}`);
    return ((await response.json()) as { token: string }).token;
  }

  return {
    endpoint,
    namespace: "default",
    pool: "default",
    // Client and worker tokens like the ones PC-222's operator issues to the controller and workers.
    clientToken: (seconds = 600) => token(seconds, []),
    // A worker also writes its pool's settings when it starts, so it needs the pool grant.
    workerToken: (seconds = 600) =>
      token(seconds, [
        { resource: "node", target: "any", operations: ["create", "read", "update", "delete", "list"] },
        { resource: "pool", target: "any", operations: ["read", "update"] },
      ]),
    async close() {
      await docker(["rm", "--force", name]).catch(() => {});
      await rm(directory, { recursive: true, force: true });
    },
  };
}
