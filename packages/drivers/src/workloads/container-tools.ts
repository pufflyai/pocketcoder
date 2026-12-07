// File and shell access to a running workload container, for an agent attached from another
// controller. The commands run on the container's host: the E2B VM, through the controller's own
// connection to it. `docker exec` keeps the workload's user and environment, so the agent can do
// exactly what the workload can, and no credential reaches the agent's side.
import { ATTACH_FILE_MAX_BYTES, type AttachExecResult } from "@pstdio/pocketcoder-contracts";
import type { WorkspaceTools } from "@pstdio/pocketcoder-runtime-core";
import { shellCommand } from "../e2b/command";

// A bash shell on the container's host. `put` stores bytes in a private file there and returns its path.
export interface HostShell {
  run(script: string, timeoutMs: number): Promise<{ exitCode: number | null; stdout: string; stderr: string }>;
  put(content: Uint8Array): Promise<string>;
}

// Output beyond this is cut from the start: the end of a command's output says how it went.
const OUTPUT_MAX_CHARS = 1024 * 1024;
// The host waits a little longer than the command, so the container's own timeout ends it first.
const HOST_GRACE_MS = 10_000;
// Runs the command with bash when the image has it, in its own process group, and kills the
// whole group at the deadline, so nothing it started keeps running in the container.
const WRAPPER = [
  "seconds=$1; command=$2; shell=sh",
  "if command -v bash >/dev/null 2>&1; then shell=bash; fi",
  'if command -v setsid >/dev/null 2>&1; then setsid "$shell" -c "$command" & else "$shell" -c "$command" & fi',
  "pid=$!",
  `( trap 'kill "$timer" 2>/dev/null; exit 0' TERM; sleep "$seconds" & timer=$!; wait "$timer" && { kill -9 -"$pid" || kill -9 "$pid"; } ) >/dev/null 2>&1 &`,
  "watcher=$!",
  'wait "$pid"; code=$?',
  'kill "$watcher" 2>/dev/null; wait "$watcher" 2>/dev/null',
  'exit "$code"',
].join("\n");

const tail = (text: string) => (text.length > OUTPUT_MAX_CHARS ? text.slice(-OUTPUT_MAX_CHARS) : text);

function failed(action: string, result: { exitCode: number | null; stderr: string }) {
  return new Error(result.stderr.trim().slice(0, 500) || `${action} failed with exit code ${result.exitCode}.`);
}

export function containerTools(host: HostShell, container: string): WorkspaceTools {
  return {
    async exec({ command, cwd, env = {}, timeoutMs }): Promise<AttachExecResult> {
      const flags = Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`]);
      const seconds = String(Math.max(1, Math.ceil(timeoutMs / 1000)));
      const args = ["docker", "exec", "--workdir", cwd, ...flags, container, "sh", "-c", WRAPPER, "tools"];
      const started = Date.now();
      const result = await host.run(shellCommand([...args, seconds, command]), timeoutMs + HOST_GRACE_MS);
      // A command killed at the deadline ends with 137; only the clock tells it from an OOM kill.
      const killed = result.exitCode === null || result.exitCode === 137;
      const timedOut = killed && Date.now() - started >= timeoutMs;
      return {
        exitCode: timedOut ? null : result.exitCode,
        timedOut,
        stdout: tail(result.stdout),
        stderr: tail(result.stderr),
      };
    },

    // The bytes pass through a private file on the host and come back as base64, so binary files
    // survive a command channel that carries text.
    async read(path) {
      const script = [
        "file=$(mktemp) || exit 1",
        `${shellCommand(["docker", "exec", container, "cat", "--", path])} > "$file"`,
        "code=$?",
        `if [ "$code" -eq 0 ] && [ "$(wc -c < "$file")" -gt ${ATTACH_FILE_MAX_BYTES} ]; then echo "The file is larger than ${ATTACH_FILE_MAX_BYTES} bytes." >&2; code=27; fi`,
        'if [ "$code" -eq 0 ]; then base64 -w0 "$file"; fi',
        'rm -f "$file"',
        'exit "$code"',
      ].join("\n");
      const result = await host.run(script, 60_000);
      if (result.exitCode !== 0) throw failed("Reading the file", result);
      return new Uint8Array(Buffer.from(result.stdout, "base64"));
    },

    async write(path, content) {
      const file = await host.put(content);
      const write = shellCommand(["docker", "exec", "-i", container, "sh", "-c", 'cat > "$1"', "write", path]);
      const result = await host.run(
        `${write} < ${shellCommand([file])}; code=$?; rm -f ${shellCommand([file])}; exit "$code"`,
        60_000,
      );
      if (result.exitCode !== 0) throw failed("Writing the file", result);
    },
  };
}
