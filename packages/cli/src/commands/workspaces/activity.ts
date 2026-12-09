import { WorkspaceActivityRangeSchema } from "@pstdio/pocketcoder-contracts";
import type { Argv } from "yargs";
import { controlPlaneClient } from "../../command/cli-context";
import { addAction } from "../command";

export function addActivityCommand(parser: Argv) {
  return addAction(
    parser,
    "activity",
    "Show workspace activity",
    (command) =>
      command.option("range", {
        choices: WorkspaceActivityRangeSchema.options,
        default: "day",
        description: "Activity time range",
      }),
    async (flags) => {
      const range = WorkspaceActivityRangeSchema.parse(flags.range);
      console.log(JSON.stringify(await controlPlaneClient().workspaces.activity(range), null, 2));
    },
  );
}
