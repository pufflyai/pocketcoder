import { existsSync } from "node:fs";
import { copyFile, cp, mkdir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");

async function run(command: string[], cwd: string, env: Record<string, string> = {}) {
  const child = Bun.spawn(command, {
    cwd,
    env: { ...Bun.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`${command.join(" ")} failed (${code}): ${stderr || stdout}`);
  return stdout;
}

// The tagged source of a shipped release with its locked dependencies, cached between runs.
export async function previousRelease(tag: string) {
  const directory = join(tmpdir(), "pocketcoder-releases", tag.replaceAll(/[@/]/g, "_"));
  if (existsSync(join(directory, "node_modules"))) return directory;
  const stage = `${directory}.staging`;
  await rm(stage, { recursive: true, force: true });
  await mkdir(stage, { recursive: true });
  await run(["sh", "-c", `git archive "$1" | tar -x -C "$2"`, "archive", tag, stage], root);
  await run(["bun", "install", "--frozen-lockfile"], stage);
  await rm(directory, { recursive: true, force: true });
  await rename(stage, directory);
  return directory;
}

// The release the pinned consumer deployment runs. Its published CLI was built from this commit.
export const PINNED_RELEASE = {
  tag: "v0.15.4",
  commit: "0fd83c5b1a7573961ee9cc2d4592fef1af4923ed",
  version: "0.15.4",
};
const PROBE = "packages/server/src/upgrade";

// The pinned release with the upgrade probe copied to the same place in its tree, so the probe
// reads and writes through that release's own code.
export async function pinnedRelease() {
  const commit = (await run(["git", "rev-parse", `${PINNED_RELEASE.tag}^{commit}`], root)).trim();
  if (commit !== PINNED_RELEASE.commit) throw new Error(`${PINNED_RELEASE.tag} points to ${commit}`);
  const directory = await previousRelease(PINNED_RELEASE.tag);
  const cli = (await Bun.file(join(directory, "packages/cli/package.json")).json()) as { version: string };
  if (cli.version !== PINNED_RELEASE.version) throw new Error(`${PINNED_RELEASE.tag} ships CLI ${cli.version}`);
  await rm(join(directory, PROBE), { recursive: true, force: true });
  await cp(join(root, PROBE), join(directory, PROBE), { recursive: true });
  return directory;
}

export interface ProbeTarget {
  root: string;
  databaseUrl?: string;
  pgliteDir?: string;
}

// Runs one probe action with the code of `tree` and returns its JSON result.
export async function runProbe(tree: string, action: string, target: ProbeTarget) {
  const output = await run(["bun", "--no-env-file", `${PROBE}/release-probe.test.ts`, action], tree, {
    PROBE_ROOT: target.root,
    PROBE_DATABASE_URL: target.databaseUrl ?? "",
    PROBE_PGLITE_DIR: target.pgliteDir ?? "",
  });
  return JSON.parse(output.trim().split("\n").at(-1) as string);
}

// Applies that release's migrations with its own `pcd db migrate`.
export async function migrateWithRelease(directory: string, databaseUrl: string) {
  return run(["bun", "--no-env-file", "packages/cli/src/index.ts", "db", "migrate"], directory, {
    POCKETCODER_DATABASE_URL: databaseUrl,
    POCKETCODER_DATABASE_SCHEMA: "pocketcoder",
  });
}

export interface SeededRelease {
  principalId: string;
  token: string;
  keyId: string;
  endedWorkspaceId: string;
  queuedWorkspaceId: string;
  checkpointId: string;
  conversationId: string | null;
}

// Writes principals, keys, templates, workspaces and history through that release's store.
export async function seedWithRelease(directory: string, databaseUrl: string, pepper: string) {
  // The server package of every release depends on the store, auth and contract packages.
  const script = join(directory, "packages/server/pocketcoder-upgrade-seed.ts");
  await copyFile(join(import.meta.dir, "seed-previous-release.ts"), script);
  const output = await run(["bun", "--no-env-file", script], directory, {
    SEED_DATABASE_URL: databaseUrl,
    SEED_PEPPER: pepper,
  });
  return JSON.parse(output.trim().split("\n").at(-1) as string) as SeededRelease;
}
