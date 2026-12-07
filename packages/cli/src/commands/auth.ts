import type { Argv } from "yargs";
import { signOutDevice } from "../command/device-session";
import { addAction, addResource } from "./command";

export function addAuthCommands(parser: Argv) {
  return addResource(parser, "auth", "Manage saved device authentication", (commands) =>
    addAction(
      commands,
      "logout",
      "Revoke and remove the saved device session",
      (args) =>
        args.option("local-only", {
          type: "boolean",
          description: "Remove the credential file without contacting the sign-in service",
        }),
      async (args) => signOutDevice(args["local-only"] === true),
    ),
  );
}
