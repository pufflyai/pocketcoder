import type { Argv } from "yargs";
import { signOutDevice } from "../command/device-session";
import { addAction, addResource, unchanged } from "./command";

export function addAuthCommands(parser: Argv) {
  return addResource(parser, "auth", "Manage saved device authentication", (commands) =>
    addAction(commands, "logout", "Revoke and remove the saved device session", unchanged, async () => {
      await signOutDevice();
    }),
  );
}
