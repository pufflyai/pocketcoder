import type { Argv } from "yargs";
import { controlPlaneClient, need } from "../../command/cli-context";
import { addAction } from "../command";
import { idOption } from "./options";

const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));
const leaseOption = (command: Argv) =>
  idOption(command).option("lease", { type: "string", demandOption: true, description: "Attach lease ID" });

// A lease lets one agent session on another controller work in this workspace's checkout.
export function addAttachLeaseCommands(parser: Argv) {
  let commands = addAction(
    parser,
    "attach-lease",
    "Issue a lease that lets one agent session work in this workspace (prints the token once)",
    (command) =>
      idOption(command)
        .option("session", { type: "string", demandOption: true, description: "Agent session ID" })
        .option("ttl", { type: "number", description: "Lifetime in seconds (30 to 3600, default 900)" }),
    async (flags) => {
      print(
        await controlPlaneClient().attachLeases.create(need(flags, "id"), {
          session: need(flags, "session"),
          ...(typeof flags.ttl === "number" ? { ttlSeconds: flags.ttl } : {}),
        }),
      );
    },
  );
  commands = addAction(commands, "attach-lease-get", "Show an attach lease", leaseOption, async (flags) => {
    print(await controlPlaneClient().attachLeases.get(need(flags, "id"), need(flags, "lease")));
  });
  return addAction(commands, "attach-lease-revoke", "Revoke an attach lease now", leaseOption, async (flags) => {
    print(await controlPlaneClient().attachLeases.revoke(need(flags, "id"), need(flags, "lease")));
  });
}
