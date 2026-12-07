import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

interface CliResult {
  exitCode: number;
  output: string;
}

interface RunCliOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  keepStdinOpen?: boolean;
  input?: string;
}

export function freePort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const port = Number(probe.port);
  probe.stop(true);
  return port;
}

// A developer's project `.env` must not leak into CLI tests. An explicit empty
// file stops discovery unless the test controls the environment itself.
const emptyEnvironmentFile = join(mkdtempSync(join(tmpdir(), "pcd-cli-env-")), "empty.env");
writeFileSync(emptyEnvironmentFile, "");

function controlsEnvironment(args: readonly string[]): boolean {
  return args.some(
    (arg) =>
      arg === "--workdir" || arg.startsWith("--workdir=") || arg === "--env-file" || arg.startsWith("--env-file="),
  );
}

export async function runCli(args: readonly string[], options: RunCliOptions = {}): Promise<CliResult> {
  const env: Record<string, string | undefined> = { ...Bun.env, NO_COLOR: "1" };
  delete env.FORCE_COLOR;
  for (const key of Object.keys(env)) if (key.startsWith("POCKETCODER_")) delete env[key];
  env.POCKETCODER_CREDENTIAL_FILE = join(dirname(emptyEnvironmentFile), "device.json");
  Object.assign(env, options.env);
  // A caller-supplied cwd controls discovery already, and may hold its own `.env`.
  const isolateEnvironment = options.cwd === undefined && !controlsEnvironment(args);
  const envFileArgs = isolateEnvironment ? ["--env-file", emptyEnvironmentFile] : [];
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", resolve(import.meta.dir, "../index.ts"), ...envFileArgs, ...args],
    {
      cwd: options.cwd ?? resolve(import.meta.dir, "../.."),
      env,
      ...(options.keepStdinOpen || options.input !== undefined ? { stdin: "pipe" as const } : {}),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (options.input !== undefined && child.stdin) {
    child.stdin.write(options.input);
    child.stdin.end();
  }
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, output: `${stdout}${stderr}` };
}
