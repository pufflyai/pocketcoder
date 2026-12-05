import type { ExecSpec } from "@pstdio/pocketcoder-contracts";
import type { runSetupSteps } from "./supervisor-setup";

export const SOURCE_CHECKOUT_STEP = "source-checkout";

// v1 templates run no setup commands, so the supervisor fetches the pinned revision itself.
// The credential reaches Git only through its environment: never argv, the remote URL or
// .git/config, so nothing in the checkout outlives the setup lease.
export async function checkoutSource(exec: ExecSpec, callbacks: Parameters<typeof runSetupSteps>[1]) {
  const source = exec.source;
  if (!source) return null;
  callbacks.setSetupPhase();
  callbacks.send("process_state", { phase: "setup", setup_step: SOURCE_CHECKOUT_STEP });
  const config = [
    ["safe.directory", source.destination],
    ...(source.credential ? [["http.extraHeader", `Authorization: Bearer ${source.credential}`]] : []),
  ];
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: String(config.length),
    ...Object.fromEntries(
      config.flatMap(([key, value], i) => [
        [`GIT_CONFIG_KEY_${i}`, key],
        [`GIT_CONFIG_VALUE_${i}`, value],
      ]),
    ),
  };
  const git = (...args: string[]) => run(["git", "-C", source.destination, ...args], env, callbacks);
  const fetched =
    (await git("init", "-q")) === 0 &&
    (await git("remote", "add", "origin", source.url)) === 0 &&
    (await git("fetch", "-q", "--tags", "origin")) === 0;
  const commit = fetched ? await resolveRevision(source.destination, source.revision, env) : null;
  if (commit && (await git("-c", "advice.detachedHead=false", "checkout", "-q", "--detach", commit)) === 0) return null;
  callbacks.log(`source checkout of ${source.repository} at ${source.revision} failed`);
  return SOURCE_CHECKOUT_STEP;
}

async function run(command: string[], env: Record<string, string>, callbacks: Parameters<typeof runSetupSteps>[1]) {
  if (callbacks.signal?.aborted) return 1;
  const proc = Bun.spawn(command, { env, stdout: "pipe", stderr: "pipe" });
  const abort = () => proc.kill("SIGKILL");
  callbacks.signal?.addEventListener("abort", abort, { once: true });
  const pumps = [callbacks.pump(proc.stdout, "stdout"), callbacks.pump(proc.stderr, "stderr")];
  const code = await proc.exited;
  await Promise.all(pumps);
  callbacks.signal?.removeEventListener("abort", abort);
  return code;
}

// A branch name resolves to the fetched remote branch first, so a local branch cannot shadow it.
async function resolveRevision(destination: string, revision: string, env: Record<string, string>) {
  for (const candidate of [`refs/remotes/origin/${revision}`, `refs/tags/${revision}`, revision]) {
    const proc = Bun.spawn(
      ["git", "-C", destination, "rev-parse", "--verify", "--quiet", "--end-of-options", `${candidate}^{commit}`],
      { env, stdout: "pipe", stderr: "ignore" },
    );
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    if (code === 0) return stdout.trim();
  }
  return null;
}
