import { CommandExitError, type Sandbox } from "e2b";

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
