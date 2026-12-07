import { readFile } from "node:fs/promises";
import type { Argv } from "yargs";
import { controlPlaneClient, need } from "../../command/cli-context";
import { addAction } from "../command";
import { sessionOption } from "./options";

const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));

// The lease is read from a file or standard input, so it stays out of shell history.
async function readLease(path: string) {
  const text = path === "-" ? await Bun.stdin.text() : await readFile(path, "utf8");
  return text.trim();
}

// While a session is attached, its agent's file and shell tools work in the target workspace.
export function addTargetCommands(parser: Argv) {
  let commands = addAction(
    parser,
    "attach-target",
    "Let the session's agent work in a workspace on another controller",
    (command) =>
      sessionOption(command)
        .option("controller", { type: "string", demandOption: true, description: "Configured target controller" })
        .option("workspace", { type: "string", demandOption: true, description: "Target workspace ID" })
        .option("lease-file", {
          type: "string",
          demandOption: true,
          description: "File holding the attach lease token, or - for stdin",
        }),
    async (flags) => {
      print(
        await controlPlaneClient().sessionTargets.attach(need(flags, "session"), {
          controller: need(flags, "controller"),
          workspaceId: need(flags, "workspace"),
          lease: await readLease(need(flags, "lease-file")),
        }),
      );
    },
  );
  commands = addAction(commands, "target", "Show the session's target workspace", sessionOption, async (flags) => {
    print(await controlPlaneClient().sessionTargets.get(need(flags, "session")));
  });
  return addAction(
    commands,
    "detach-target",
    "Detach the session from its target and revoke the lease",
    sessionOption,
    async (flags) => {
      print(await controlPlaneClient().sessionTargets.detach(need(flags, "session")));
    },
  );
}
