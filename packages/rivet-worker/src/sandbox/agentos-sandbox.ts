// One agentOS VM per workspace actor. Pi's file and shell tools run in it, and credential leases are
// written into it. Its files stay in the VM's memory and never touch the worker's disk.
import { dirname } from "node:path";
import type { LeaseFiles } from "@pstdio/pocketcoder-supervisor/embedded";
import { AgentOs } from "@rivet-dev/agentos-core";
import type { Sandbox } from "@rivet-dev/sandbox-adapter";

export const WORKSPACE_ROOT = "/workspace";

export async function openSandbox() {
  // No network inside the VM: Pi reaches the model from the worker, and templates with a
  // restricted egress policy are refused before an actor starts.
  const vm = await AgentOs.create({
    permissions: { fs: "allow", env: "allow", childProcess: "allow", network: "deny" },
  });
  await vm.filesystem.mkdir(WORKSPACE_ROOT, { recursive: true });
  const sandbox: Sandbox = {
    cwd: WORKSPACE_ROOT,
    async exec(command, options) {
      const result = await vm.process.exec(command, {
        cwd: options.cwd,
        env: options.env,
        timeoutMs: options.timeoutMs || undefined,
        signal: options.signal,
        onStdout: options.onData,
        onStderr: options.onData,
        output: { capture: "all" },
      });
      return {
        exitCode: result.exitCode ?? null,
        timedOut: result.outcome === "timed_out",
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
      };
    },
    readFile: (path) => vm.filesystem.readFile(path),
    writeFile: (path, content) => vm.filesystem.writeFile(path, content),
    mkdir: (path) => vm.filesystem.mkdir(path, { recursive: true }),
    stat: async (path) => ({ isDirectory: (await vm.filesystem.stat(path)).isDirectory }),
    readdir: (path) => vm.filesystem.readdir(path),
    exists: (path) => vm.filesystem.exists(path),
  };
  return { sandbox, filesystem: vm.filesystem, leaseFiles: leaseFiles(vm), dispose: () => vm.dispose() };
}

export type WorkspaceSandbox = Awaited<ReturnType<typeof openSandbox>>;

// Lease files inside the VM, written and removed in order. Pi reads a session's lease from here
// for every model call, and the agent's shell sees only its own workspace's expiring leases.
function leaseFiles(vm: AgentOs): LeaseFiles {
  let queue = Promise.resolve();
  const next = (work: () => Promise<void>) => {
    const done = queue.then(work);
    queue = done.catch(() => {});
    return done;
  };
  return {
    write: (path, credential) =>
      next(async () => {
        await vm.filesystem.mkdir(dirname(path), { recursive: true });
        await vm.filesystem.writeFile(path, credential);
      }),
    remove: (path) => void next(() => vm.filesystem.remove(path)),
    close: () => queue,
  };
}
