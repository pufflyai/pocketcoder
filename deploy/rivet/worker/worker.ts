// Reference Rivet worker for the PC-222 Engine profiles. It hosts two actors that the
// smoke, restart, backup and saturation checks use. PC-223 replaces it with the
// PocketCoder Pi worker; the deployment shape stays the same.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { hostname } from "node:os";
import { AgentOs } from "@rivet-dev/agentos-core";
import { actor, setup } from "rivetkit";
import { db } from "rivetkit/db";

// The token comes from a mounted file, not the environment, so child processes such as
// the agentOS sidecar never inherit it.
const token = readFileSync(process.env.RIVET_TOKEN_FILE ?? "/run/secrets/rivet/token", "utf8").trim();
const tokenDigest = createHash("sha256").update(token).digest("hex");

type Entry = { id: string; value: string; node: string };

// Every accepted append is a committed SQLite row. The engine replicates the commit
// before the action returns, so an acknowledged id must survive restarts and restores.
const ledger = actor({
  db: db({
    onMigrate: async (database) => {
      await database.execute(
        "CREATE TABLE IF NOT EXISTS entries (id TEXT PRIMARY KEY, value TEXT NOT NULL, node TEXT NOT NULL)",
      );
    },
  }),
  actions: {
    append: async (c, id: string, value: string) => {
      // A retried request id keeps its first value, so client retries never duplicate work.
      await c.db.execute(
        "INSERT INTO entries (id, value, node) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING",
        id,
        value,
        hostname(),
      );
      return { node: hostname() };
    },
    read: async (c) => {
      const entries = (await c.db.execute("SELECT id, value, node FROM entries ORDER BY id")) as Entry[];
      return { node: hostname(), entries };
    },
  },
});

// Paths a guest might use to reach worker or cluster credentials.
const probeCommands = [
  "env",
  "cat /proc/self/environ",
  "cat /proc/1/environ",
  "ls -la /run/secrets /var/run/secrets /etc/rivet",
  "cat /run/secrets/rivet/token",
  "cat /var/run/secrets/kubernetes.io/serviceaccount/token",
];

// Runs commands inside a fresh agentOS guest and reports whether any output contains
// the worker token. It returns only a boolean and short output, never the token.
const guest = actor({
  actions: {
    probe: async () => {
      const vm = await AgentOs.create({
        permissions: { fs: "allow", env: "allow", childProcess: "allow", network: "allow" },
      });
      try {
        const results = [];
        for (const command of probeCommands) {
          const run = await vm.process.exec(command, { output: { capture: "all" } });
          const output = `${run.stdout ?? ""}${run.stderr ?? ""}`;
          results.push({
            command,
            exitCode: run.exitCode,
            leaked: output.includes(token) || output.includes(tokenDigest),
            output: output.slice(0, 240),
          });
        }
        return { node: hostname(), results };
      } finally {
        await vm.dispose();
      }
    },
  },
});

const registry = setup({ use: { ledger, guest }, token });
registry.start();

const routes: Record<string, () => Response | Promise<Response>> = {
  "/health": () => registry.routes.health(),
  "/metrics": () => registry.routes.prometheusMetrics(),
};

// Probes and Prometheus scrape this listener. Actor traffic uses the outbound connection.
createServer(async (request, response) => {
  const route = routes[request.url ?? ""];
  const reply = route ? await route() : new Response(null, { status: 404 });
  response.writeHead(reply.status, Object.fromEntries(reply.headers));
  response.end(Buffer.from(await reply.arrayBuffer()));
}).listen(Number(process.env.WORKER_HTTP_PORT ?? 8080));
