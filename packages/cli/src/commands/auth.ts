import type { Argv } from "yargs";
import { need } from "../command/cli-context";
import { signInDevice } from "../command/device-login";
import { signOutDevice } from "../command/device-session";
import { addAction, addResource } from "./command";

export function addAuthCommands(parser: Argv) {
  return addResource(parser, "auth", "Manage saved device authentication", (commands) => {
    addAction(
      commands,
      "login <url>",
      "Sign in to a PocketCoder gateway",
      (args) =>
        args
          .positional("url", { type: "string", description: "Gateway HTTPS origin" })
          .option("browser", { type: "boolean", default: true, description: "Open the system browser" }),
      async (args) => signInDevice(need(args, "url"), args.browser !== false),
    );
    return addAction(
      commands,
      "logout",
      "Revoke and remove the saved device session",
      (args) =>
        args.option("local-only", {
          type: "boolean",
          description: "Remove the credential file without contacting the sign-in service",
        }),
      async (args) => signOutDevice(args["local-only"] === true),
    );
  });
}
