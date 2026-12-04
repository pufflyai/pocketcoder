import { resolve } from "node:path";
import { TEST_DATABASE_URL } from "@pstdio/pocketcoder-db/testing";
import { SQL } from "bun";

export const root = resolve(import.meta.dir, "../..");

type Turn = { requestId: string; turnId: string; state: string; userMessages: number };
type Workspace = { state: string; outputs: unknown; logs: unknown };
export interface View {
  workspaces: Record<"active" | "stopped" | "purged", Workspace>;
  checkpoint: { id: string; status: number; state: string | null; label: string | null };
  sessions: Record<"bound" | "unbound", Turn[]>;
  exports: { sha256: string; content: string; sizeBytes: number }[];
  attachment: { sha256: string; sizeBytes: number };
  keys: Record<string, number>;
  templates: string[];
}
export interface Cutover {
  turn: { requestId: string; turnId: string };
  lost: string;
  operationId: string;
}

type Child = ReturnType<typeof candidate>;

function candidate(command: string[], env: Record<string, string>) {
  return Bun.spawn(["bun", "--no-env-file", ...command], {
    cwd: root,
    env: { ...Bun.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
}

// PostgreSQL converts with `pcd db migrate`.
export const candidateMigrate = (databaseUrl: string) =>
  candidate(["packages/cli/src/index.ts", "db", "migrate"], { POCKETCODER_DATABASE_URL: databaseUrl });

// PGlite converts when the candidate first opens the folder.
export const candidateOpen = (fixture: string) =>
  candidate(["packages/server/src/upgrade/release-probe.test.ts", "observe"], { PROBE_ROOT: fixture });

export async function finished(child: Child) {
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`candidate command failed (${code}): ${stderr || stdout}`);
  return stdout;
}

// Stops a conversion part way, as a crash or an operator would, then runs it to the end.
export async function interruptedThenComplete(start: () => Child, afterMs: number) {
  const interrupted = start();
  await Bun.sleep(afterMs);
  interrupted.kill("SIGKILL");
  await interrupted.exited;
  return finished(start());
}

// A copy taken while no controller runs. Restoring it is pointing the release at the copy; the
// release replays the kept deletion journal when it opens the database.
export async function backupDatabase(databaseUrl: string) {
  const source = new URL(databaseUrl).pathname.slice(1);
  const name = `${source}_backup`;
  const server = new SQL(TEST_DATABASE_URL as string, { max: 1 });
  await server.unsafe(`CREATE DATABASE "${name}" TEMPLATE "${source}"`);
  const url = new URL(databaseUrl);
  url.pathname = `/${name}`;
  return {
    target: { databaseUrl: url.toString() },
    async drop() {
      await server.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await server.end();
    },
  };
}

// The candidate's view: the seeded records, plus two completed turns, the old compute fenced
// and the purged workspace's outputs, logs and checkpoint gone.
export function afterCutover(seeded: View, cutover: Cutover, lostTurnId: string): View {
  const completed = (requestId: string, turnId: string, message: string) => ({
    requestId,
    turnId,
    state: "terminal",
    outcome: "completed",
    finalResponse: `done:${message}`,
    userMessages: 1,
    finalMessages: 3,
  });
  return {
    ...seeded,
    workspaces: {
      ...seeded.workspaces,
      active: { ...seeded.workspaces.active, state: "canceled" },
      stopped: { ...seeded.workspaces.stopped, outputs: [], logs: [] },
    },
    checkpoint: { ...seeded.checkpoint, status: 404, state: null, label: null },
    sessions: {
      ...seeded.sessions,
      bound: [
        ...seeded.sessions.bound,
        completed(cutover.turn.requestId, cutover.turn.turnId, "complete after the upgrade"),
        completed(cutover.lost, lostTurnId, "complete with a lost reply"),
      ],
    },
  };
}

// Every request ID is visible once, with at most one user message.
export function visibleOnce(view: View) {
  const turns = Object.values(view.sessions).flat();
  return (
    new Set(turns.map((turn) => turn.requestId)).size === turns.length && turns.every((turn) => turn.userMessages <= 1)
  );
}

// Counts, hashes and key checks attached to the ticket and the release notes.
export function summary(view: View) {
  const turns = Object.values(view.sessions).flat();
  return {
    keys: view.keys,
    templates: view.templates.length,
    workspaces: Object.values(view.workspaces).map((workspace) => workspace.state),
    requests: turns.length,
    terminal: turns.filter((turn) => turn.state === "terminal").length,
    exports: view.exports.map((item) => `${item.sha256} ${item.sizeBytes}`),
    attachment: `${view.attachment.sha256} ${view.attachment.sizeBytes}`,
    checkpoint: view.checkpoint.status,
  };
}
