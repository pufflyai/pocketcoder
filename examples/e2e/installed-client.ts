// Packs the published SDK and CLI from this checkout and installs them into an empty folder, as a
// consumer installs them from npm. Programs copied there resolve only the installed packages.
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { packPackage } from "../../scripts/check-sdk-package";
import { command } from "./local-process";

const ROOT = resolve(import.meta.dir, "../..");

export async function installClient(programs: string[]) {
  const directory = await mkdtemp(join(tmpdir(), "pocketcoder-installed-client-"));
  const dependencies: Record<string, string> = {};
  for (const name of ["sdk", "cli"]) {
    const source = resolve(ROOT, "packages", name);
    await command(["bun", "run", "build"], { cwd: source, quiet: true });
    dependencies[`@pstdio/pocketcoder-${name}`] = `file:${await packPackage(source, directory, name)}`;
  }
  await Bun.write(
    join(directory, "package.json"),
    JSON.stringify({ name: "installed-client", private: true, type: "module", dependencies }),
  );
  await command(["bun", "install", "--ignore-scripts", "--cache-dir", join(directory, "cache")], {
    cwd: directory,
    quiet: true,
  });
  for (const program of programs) await copyFile(program, join(directory, basename(program)));
  // The client reads its settings from POCKETCODER_CHECK and prints one JSON line.
  async function run(program: string, args: string[], check: unknown) {
    const { stdout } = await command(["bun", "--no-env-file", program, ...args], {
      cwd: directory,
      env: { POCKETCODER_CHECK: JSON.stringify(check) },
      quiet: true,
    });
    return JSON.parse(stdout.split("\n").at(-1) ?? "");
  }
  // The installed `pcd` launcher, which starts the native CLI built for this platform.
  async function cli(args: string[], env: { POCKETCODER_URL: string; POCKETCODER_KEY: string }) {
    const { stdout } = await command(["bun", join(directory, "node_modules/.bin/pcd"), ...args], {
      cwd: directory,
      env,
      quiet: true,
    });
    return JSON.parse(stdout);
  }
  return { directory, run, cli, close: () => rm(directory, { recursive: true, force: true }) };
}
