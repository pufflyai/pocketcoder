// Operator checks for the Rivet Engine profiles. Run inside the cluster from the
// trusted side with a client token file. Output is JSON without credentials.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createClient } from "rivetkit/client";

type Entry = { id: string; value: string; node: string };
type Ledger = {
  append(id: string, value: string): Promise<{ node: string }>;
  read(): Promise<{ node: string; entries: Entry[] }>;
};

const client = createClient({
  endpoint: process.env.RIVET_ENDPOINT,
  namespace: process.env.RIVET_NAMESPACE ?? "default",
  token: readFileSync(process.env.RIVET_TOKEN_FILE ?? "/run/secrets/rivet/token", "utf8").trim(),
  // biome-ignore lint/suspicious/noExplicitAny: the worker registry type lives in another process.
}) as any;

const ledger = (key: string): Ledger => client.ledger.getOrCreate([key]);
const keys = (run: string, count: number) => Array.from({ length: count }, (_, i) => `${run}-${i}`);
const errorCode = (error: unknown) => {
  const e = error as { group?: string; code?: string; message?: string };
  return e.group && e.code ? `${e.group}.${e.code}` : (e.message ?? String(error)).slice(0, 120);
};

async function pool<T>(items: T[], parallel: number, work: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(parallel, items.length) }, async () => {
      while (next < items.length) await work(items[next++] as T);
    }),
  );
}

// Writes entries and records each acknowledged id, so a later read can prove none were lost.
async function write(run: string, actors: number, entries: number, parallel: number, ackFile: string) {
  const acked: Record<string, string[]> = {};
  const nodes: Record<string, number> = {};
  const errors: Record<string, number> = {};
  const latencies: number[] = [];
  const started = Date.now();
  await pool(keys(run, actors), parallel, async (key) => {
    acked[key] = [];
    for (let i = 0; i < entries; i++) {
      const id = `e-${String(i).padStart(5, "0")}`;
      const begin = Date.now();
      try {
        const { node } = await ledger(key).append(id, `${key}:${id}`);
        latencies.push(Date.now() - begin);
        acked[key]?.push(id);
        if (i === 0) nodes[node] = (nodes[node] ?? 0) + 1;
      } catch (error) {
        const code = errorCode(error);
        errors[code] = (errors[code] ?? 0) + 1;
      }
    }
  });
  writeFileSync(ackFile, JSON.stringify(acked));
  latencies.sort((a, b) => a - b);
  const at = (q: number) => latencies[Math.min(latencies.length - 1, Math.floor(q * latencies.length))];
  const total = Object.values(acked).reduce((sum, ids) => sum + ids.length, 0);
  return {
    run,
    actors,
    attempted: actors * entries,
    acked: total,
    errors,
    nodes,
    seconds: (Date.now() - started) / 1000,
    p50Ms: at(0.5),
    p95Ms: at(0.95),
    p99Ms: at(0.99),
    maxMs: latencies.at(-1),
  };
}

// Retries refused reads with a growing pause. Overload refusals are expected right after
// a saturation run, while many sleeping actors wake at once.
async function readWithRetry(key: string, refusals: Record<string, number>) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await ledger(key).read();
    } catch (error) {
      const code = errorCode(error);
      refusals[code] = (refusals[code] ?? 0) + 1;
      if (attempt === 20) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
    }
  }
}

// Reads every actor and compares it with the acknowledged ids. Missing ids are lost work.
async function read(run: string, actors: number, parallel: number, ackFile: string) {
  const acked: Record<string, string[]> = existsSync(ackFile) ? JSON.parse(readFileSync(ackFile, "utf8")) : {};
  const digest = createHash("sha256");
  const nodes: Record<string, number> = {};
  let rows = 0;
  let missing = 0;
  const states: Record<string, Entry[]> = {};
  const refusals: Record<string, number> = {};
  await pool(keys(run, actors), parallel, async (key) => {
    const state = await readWithRetry(key, refusals);
    nodes[state.node] = (nodes[state.node] ?? 0) + 1;
    states[key] = state.entries;
    const present = new Set(state.entries.map((entry) => entry.id));
    missing += (acked[key] ?? []).filter((id) => !present.has(id)).length;
  });
  for (const key of Object.keys(states).sort()) {
    for (const entry of states[key] ?? []) {
      rows++;
      digest.update(`${key}\t${entry.id}\t${entry.value}\n`);
    }
  }
  return { run, actors, rows, missing, sha256: digest.digest("hex"), nodes, refusals };
}

const [command = "", run = "check", ...rest] = process.argv.slice(2);
const [actors = 2, entries = 5, parallel = 8] = rest.map(Number);
const ackFile = process.env.ACK_FILE ?? `/tmp/${run}-acked.json`;

let result: unknown;
if (command === "write") result = await write(run, actors, entries, parallel, ackFile);
else if (command === "read") result = await read(run, actors, parallel, ackFile);
else if (command === "probe") result = await client.guest.getOrCreate([run]).probe();
else throw new Error("usage: check.ts write|read|probe <run> [actors] [entries] [parallel]");
console.log(JSON.stringify(result));
process.exit(0);
