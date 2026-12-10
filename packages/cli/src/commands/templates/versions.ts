import { TemplateUsageKindSchema } from "@pstdio/pocketcoder-contracts";
import type { Argv } from "yargs";
import { controlPlaneClient, need } from "../../command/cli-context";
import { addAction } from "../command";

function versionArgs(command: Argv) {
  return command.positional("name", { type: "string" }).positional("version", { type: "string" });
}

export function addVersionCommands(parser: Argv) {
  addAction(
    parser,
    "usage <name> <version>",
    "List sessions or workloads using a template version",
    (command) =>
      versionArgs(command)
        .option("kind", { choices: TemplateUsageKindSchema.options })
        .option("cursor", { type: "string" })
        .option("limit", { type: "number" }),
    async (flags) => {
      const kind = flags.kind === undefined ? undefined : TemplateUsageKindSchema.parse(flags.kind);
      const cursor = typeof flags.cursor === "string" ? flags.cursor : undefined;
      const limit = typeof flags.limit === "number" ? flags.limit : undefined;
      const result = await controlPlaneClient().templates.usage(need(flags, "name"), need(flags, "version"), {
        kind,
        cursor,
        limit,
      });
      console.log(JSON.stringify(result, null, 2));
    },
  );
  return addAction(parser, "retire <name> <version>", "Retire a template version", versionArgs, async (flags) => {
    const result = await controlPlaneClient().templates.retire(need(flags, "name"), need(flags, "version"));
    console.log(JSON.stringify(result, null, 2));
  });
}
