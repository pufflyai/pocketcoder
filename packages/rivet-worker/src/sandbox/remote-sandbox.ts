// The tools of a session attached to a workspace on another controller, such as an E2B dev
// machine. Every call goes to this worker's controller with the turn's grant. The controller
// holds the lease and forwards the call, so the lease never enters this worker.
import {
  ATTACH_EXEC_MAX_MS,
  AttachExecResultSchema,
  type AttachOperation,
  AttachReadResultSchema,
  type SessionTargetGrant,
} from "@pstdio/pocketcoder-contracts";
import type { Sandbox, SandboxExecOptions } from "@rivet-dev/sandbox-adapter";

const quote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

export function remoteSandbox(grant: SessionTargetGrant): Sandbox {
  async function call(operation: AttachOperation, signal?: AbortSignal) {
    const response = await fetch(grant.url, {
      method: "POST",
      headers: { authorization: `Bearer ${grant.token}`, "content-type": "application/json" },
      body: JSON.stringify({ operation }),
      signal,
    });
    const body = (await response.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
    if (response.ok) return body;
    // The agent reads this, so it says why the call failed, for example that the lease ended.
    const error = body?.error;
    throw new Error(error?.code ? `${error.code}: ${error.message}` : `The target answered ${response.status}.`);
  }

  async function exec(command: string, options: SandboxExecOptions) {
    const timeoutMs = Math.min(options.timeoutMs || ATTACH_EXEC_MAX_MS, ATTACH_EXEC_MAX_MS);
    const operation = { op: "exec" as const, command, cwd: options.cwd, env: options.env, timeoutMs };
    const result = AttachExecResultSchema.parse(await call(operation, options.signal));
    // The target returns the output when the command ends, so it arrives as one chunk.
    const output = `${result.stdout}${result.stderr}`;
    if (output) options.onData?.(new TextEncoder().encode(output));
    return result;
  }

  // A shell check in the target. A failure carries the command's own error, such as a missing path.
  async function shell(script: string) {
    const result = await exec(script, { cwd: grant.root });
    if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `exit ${result.exitCode}`);
    return result.stdout;
  }

  return {
    cwd: grant.root,
    exec,
    async readFile(path) {
      const { contentBase64 } = AttachReadResultSchema.parse(await call({ op: "read", path }));
      return new Uint8Array(Buffer.from(contentBase64, "base64"));
    },
    async writeFile(path, content) {
      await call({ op: "write", path, contentBase64: Buffer.from(content).toString("base64") });
    },
    mkdir: async (path) => void (await shell(`mkdir -p -- ${quote(path)}`)),
    stat: async (path) => {
      const kind = await shell(
        `if [ -d ${quote(path)} ]; then echo d; elif [ -e ${quote(path)} ]; then echo f; else echo "No such file or directory" >&2; exit 1; fi`,
      );
      return { isDirectory: kind.trim() === "d" };
    },
    readdir: async (path) => (await shell(`ls -A1 -- ${quote(path)}`)).split("\n").filter(Boolean),
    exists: async (path) => (await exec(`test -e ${quote(path)}`, { cwd: grant.root })).exitCode === 0,
  };
}
