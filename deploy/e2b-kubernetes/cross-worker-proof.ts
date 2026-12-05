// Cross-worker proof for the multi-worker E2B install: boot a sandbox on one worker, pause it,
// then resume it after that worker is gone and compare file hashes. It runs on the control node
// in the stack's node-e2b image (Node 22 strips the types); see README.md for the command.
// Usage: cross-worker-proof.ts nodes | boot <node> | resume | kill
import { readFileSync, writeFileSync } from "node:fs";
import { Sandbox } from "e2b";

const api = process.env.E2B_API_URL;
const admin = readFileSync("/secrets/admin-token", "utf8").trim();
process.env.E2B_API_KEY = readFileSync("/run/e2b/team-api-key", "utf8").trim();
const STATE = "/evidence/proof-state.json";
const FILES = "/home/user/proof";

type Node = { id: string; status: string; sandboxCount: number; version: string };
type State = { sandboxId: string; booted: string[]; before: string[] };

async function adminCall(path: string, init: RequestInit = {}) {
  const res = await fetch(`${api}${path}`, {
    ...init,
    headers: { "X-Admin-Token": admin, "Content-Type": "application/json" },
  });
  if (!res.ok) throw new Error(`${init.method ?? "GET"} ${path} failed with ${res.status}`);
  return res.status === 204 ? null : res.json();
}

const nodes = async () => (await adminCall("/nodes")) as Node[];
const setStatus = (node: string, status: string) =>
  adminCall(`/nodes/${node}`, { method: "POST", body: JSON.stringify({ status }) });

// The admin API lists the sandboxes each node runs; a lost node answers with an error.
async function placement(sandboxId: string) {
  const found: string[] = [];
  for (const node of await nodes()) {
    const list = await adminCall(`/nodes/${node.id}/sandboxes`).catch(() => null);
    if (JSON.stringify(list).includes(sandboxId)) found.push(node.id);
  }
  return found;
}

async function hashes(sandbox: Sandbox) {
  const run = await sandbox.commands.run(`sha256sum ${FILES}/*`);
  return run.stdout.trim().split("\n");
}

const log = (step: string, data: object) =>
  console.log(JSON.stringify({ at: new Date().toISOString(), step, ...data }));
const readState = () => JSON.parse(readFileSync(STATE, "utf8")) as State;
const [phase, target] = process.argv.slice(2);

if (phase === "nodes") {
  log("nodes", {
    nodes: (await nodes()).map(({ id, status, sandboxCount, version }) => ({ id, status, sandboxCount, version })),
  });
} else if (phase === "boot") {
  // Drain the other workers so the create lands on the target, then make them ready again.
  const others = (await nodes()).map((node) => node.id).filter((id) => id !== target);
  for (const node of others) await setStatus(node, "draining");
  const sandbox = await Sandbox.create("base", { timeoutMs: 3_600_000 }).finally(async () => {
    for (const node of others) await setStatus(node, "ready");
  });
  await sandbox.commands.run(
    `mkdir -p ${FILES} && head -c 8388608 /dev/urandom > ${FILES}/random.bin && echo saved > ${FILES}/note.txt && sync`,
  );
  const state: State = {
    sandboxId: sandbox.sandboxId,
    booted: await placement(sandbox.sandboxId),
    before: await hashes(sandbox),
  };
  log("booted", state);
  await sandbox.pause();
  log("paused", { sandboxId: sandbox.sandboxId });
  writeFileSync(STATE, JSON.stringify(state, null, 2));
} else if (phase === "resume") {
  const state = readState();
  const started = Date.now();
  const sandbox = await Sandbox.connect(state.sandboxId, { timeoutMs: 3_600_000 });
  const resumeMs = Date.now() - started;
  const after = await hashes(sandbox);
  const same = JSON.stringify(after) === JSON.stringify(state.before);
  log("resumed", { ...state, placement: await placement(state.sandboxId), resumeMs, after, same });
  if (!same) process.exit(1);
} else if (phase === "kill") {
  await Sandbox.kill(readState().sandboxId);
  log("killed", { sandboxId: readState().sandboxId });
} else {
  throw new Error("Usage: cross-worker-proof.ts nodes | boot <node> | resume | kill");
}
