import { randomUUID } from "node:crypto";
import { CommandExitError, type Sandbox, TimeoutError } from "e2b";
import type { HostShell } from "../workloads/container-tools";
import { VM_DATA } from "./inputs";

export function shellCommand(args: string[]) {
  return args.map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(" ");
}

export function sandboxCommand(sandbox: Sandbox) {
  return async (args: string[], timeoutMs = 30_000) => {
    try {
      const result = await sandbox.commands.run(shellCommand(args), { user: "root", timeoutMs });
      return result.stdout.trim();
    } catch (error) {
      if (!(error instanceof CommandExitError)) throw error;
      throw new Error(`${args[0]} failed (${error.exitCode}): ${error.stderr.trim().slice(0, 500)}`, { cause: error });
    }
  };
}

export type SandboxCommand = ReturnType<typeof sandboxCommand>;

// The container tools' host shell: a root shell in the VM. Files pass through the controller's
// private VM folder, which the workload cannot see.
export function vmShell(sandbox: Sandbox): HostShell {
  return {
    async run(script, timeoutMs) {
      try {
        const result = await sandbox.commands.run(script, { user: "root", timeoutMs });
        return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
      } catch (error) {
        if (error instanceof CommandExitError)
          return { exitCode: error.exitCode, stdout: error.stdout, stderr: error.stderr };
        if (error instanceof TimeoutError) return { exitCode: null, stdout: "", stderr: error.message };
        throw error;
      }
    },
    async put(content) {
      const path = `${VM_DATA}/attach-${randomUUID()}`;
      await sandbox.files.write(path, new Blob([new Uint8Array(content)]), { user: "root" });
      return path;
    },
  };
}
