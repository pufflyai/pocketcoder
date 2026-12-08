// One agentOS VM per workspace actor. Pi's file and shell tools run in it, and credential leases are
// written into it. Its files stay in the VM's memory and never touch the worker's disk.
import { dirname } from "node:path";
import type { AgentSandboxSpec, WorkloadPackage } from "@pstdio/pocketcoder-contracts";
import type { LeaseFiles } from "@pstdio/pocketcoder-supervisor/embedded";
import { AgentOs } from "@rivet-dev/agentos-core";
import type { Sandbox } from "@rivet-dev/sandbox-adapter";
import { sandboxNetwork } from "./network-rules";

export const WORKSPACE_ROOT = "/workspace";
const NO_SOFTWARE: AgentSandboxSpec = { network: { mode: "restricted", allow: [] }, packages: [] };

// loopbackPorts are ports on the worker's own loopback that the agent may reach. agentOS opens them
// for every VM whatever its network policy, so they are for local tests and mirrors only.
export async function openSandbox(spec = NO_SOFTWARE, { loopbackPorts = [] as number[] } = {}) {
  // Pi itself reaches the model from the worker, so the VM's network serves only the agent's tools.
  const vm = await AgentOs.create({
    permissions: { fs: "allow", env: "allow", childProcess: "allow", network: sandboxNetwork(spec.network) },
    loopbackExemptPorts: loopbackPorts,
    // Only for a package mirror on the worker's loopback. The digest still checks every byte.
    packageResolver: { allowInsecureLocalHttp: true },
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
  return {
    sandbox,
    filesystem: vm.filesystem,
    evaluate: vm.javascript.evaluate,
    agentContent: spec.agentContent,
    leaseFiles: leaseFiles(vm),
    // Installs the template's packages; their commands land in /opt/agentos/bin on the agent's PATH.
    async install() {
      for (const pkg of spec.packages) await install(vm, pkg);
    },
    dispose: () => vm.dispose(),
  };
}

export type WorkspaceSandbox = Awaited<ReturnType<typeof openSandbox>>;

// agentOS checks the digest before it links anything. The name, version and exact command list are
// checked after; a mismatch fails the workspace, so the agent never runs an undeclared entrypoint.
async function install(vm: AgentOs, pkg: WorkloadPackage) {
  const installed = await vm.software.install({ type: "url", url: pkg.url, expectedDigest: pkg.digest });
  if (
    installed.packageName !== pkg.name ||
    installed.version !== pkg.version ||
    [...installed.commands].sort().join() !== [...pkg.commands].sort().join()
  )
    throw new Error(`Package ${pkg.name} ${pkg.version} differs from its template declaration.`);
}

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
    remove: (path) => next(() => vm.filesystem.remove(path)),
    close: () => queue,
  };
}
