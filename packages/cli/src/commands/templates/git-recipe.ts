import type { Argv } from "yargs";
import { controlPlaneClient, need } from "../../command/cli-context";
import { addAction } from "../command";

export function addGitRecipeCommands(parser: Argv) {
  for (const [command, description, action] of [
    ["validate-git", "Resolve and validate a pinned Git recipe through the API", "validateGit"],
    ["publish-git", "Publish a pinned Git recipe through the API", "publishGit"],
  ] as const) {
    addAction(
      parser,
      `${command} <url> <revision> <path>`,
      description,
      (args) =>
        args
          .positional("url", { type: "string", demandOption: true, description: "Approved Git repository URL" })
          .positional("revision", { type: "string", demandOption: true, description: "Full Git commit ID" })
          .positional("path", {
            type: "string",
            demandOption: true,
            description: "Recipe JSON path in the repository",
          }),
      async (flags) => {
        const source = { url: need(flags, "url"), revision: need(flags, "revision"), path: need(flags, "path") };
        const item = await controlPlaneClient().templates[action](source);
        console.log(JSON.stringify(item, null, 2));
      },
    );
  }
  return parser;
}
