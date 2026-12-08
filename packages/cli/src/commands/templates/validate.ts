import { AuthoredTemplateSchema, digestOf } from "@pstdio/pocketcoder-contracts";
import { loadTemplateSource } from "@pstdio/pocketcoder-runtime-core";
import type { Argv } from "yargs";
import { type Flags, fail } from "../../command/cli-context";
import { addAction } from "../command";

function templateFiles(flags: Flags) {
  return Array.isArray(flags.files) ? flags.files.map(String) : [];
}

export function addValidateCommand(parser: Argv) {
  return addAction(
    parser,
    "validate <files..>",
    "Validate template manifests offline",
    (command) =>
      command.positional("files", {
        type: "string",
        array: true,
        description: "Template manifest files",
      }),
    async (flags) => {
      const files = templateFiles(flags);
      if (files.length === 0) fail("provide at least one template file");
      let valid = true;
      for (const file of files) {
        if (!(await validateFile(file))) valid = false;
      }
      if (!valid) process.exit(1);
    },
  );
}

async function validateFile(file: string) {
  try {
    const result = AuthoredTemplateSchema.safeParse(await loadTemplateSource(file));
    if (!result.success) {
      for (const issue of result.error.issues) {
        const field = issue.path.join(".") || "template";
        console.error(`${file}: ${field}: ${issue.message}`);
      }
      return false;
    }
    const manifest = result.data;
    console.log(
      `${file}: ok (${manifest.metadata.name}@${manifest.spec.version}, ${digestOf(manifest).slice(0, 19)}...)`,
    );
    return true;
  } catch (error) {
    console.error(`${file}: INVALID: ${error instanceof Error ? error.message : error}`);
    return false;
  }
}
