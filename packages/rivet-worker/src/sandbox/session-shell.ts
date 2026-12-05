// The agent's shell environment for one session. A template package's env names lease files by
// their workspace path; each session's leases live in its own folder, so its shell gets that copy.
import type { Sandbox } from "@rivet-dev/sandbox-adapter";

const LEASES = "/run/pocketcoder/secrets/leases/";

export function sessionShellEnv(env: Record<string, string>, sessionId: string) {
  return Object.fromEntries(
    Object.entries(env).map(([key, value]) => {
      const name = value.startsWith(LEASES) ? value.slice(LEASES.length) : null;
      return [key, name && !name.includes("/") ? `${LEASES}sessions/${sessionId}/${name}` : value];
    }),
  );
}

// Pi's own variables win, so a template cannot change how a tool call runs.
export function withShellEnv(sandbox: Sandbox, env: Record<string, string>): Sandbox {
  return {
    ...sandbox,
    exec: (command, options) => sandbox.exec(command, { ...options, env: { ...env, ...options.env } }),
  };
}
