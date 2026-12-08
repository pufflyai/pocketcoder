import type { Argv } from "yargs";
import { addResource } from "../command";
import { addGitRecipeCommands } from "./git-recipe";
import { addImportCommand } from "./import";
import { addListCommand } from "./list";
import { addRenderCommand } from "./render";
import { addValidateCommand } from "./validate";
import { addVersionCommands } from "./versions";

export function addTemplateCommands(parser: Argv) {
  return addResource(parser, "templates", "Validate and inspect templates", (commands) =>
    addVersionCommands(
      addGitRecipeCommands(addImportCommand(addListCommand(addRenderCommand(addValidateCommand(commands))))),
    ),
  );
}
