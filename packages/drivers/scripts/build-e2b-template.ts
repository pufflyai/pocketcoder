import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { runtimeTemplateDefinition } from "@pstdio/pocketcoder-contracts";
import { defaultBuildLogger, Template } from "e2b";
import { e2bBuildTagPrefix } from "../src/e2b/recipe-pin";
import { e2bTemplate, e2bTemplateBuild, e2bTemplateRecipe } from "../src/e2b/template-recipe";

// Build the VM recipe for one rendered PocketCoder template on the self-hosted E2B API.
// Use the controller's E2B settings so the alias matches what the driver looks up.
const [templateFile] = process.argv.slice(2);
const { POCKETCODER_E2B_API_URL: apiUrl, POCKETCODER_E2B_API_KEY_FILE: keyFile } = process.env;
if (!templateFile || !apiUrl || !keyFile)
  throw new Error(
    "Usage: POCKETCODER_E2B_API_URL=... POCKETCODER_E2B_API_KEY_FILE=... [POCKETCODER_EGRESS_IMAGE=...] template:e2b <template.json>",
  );
const file = JSON.parse(readFileSync(templateFile, "utf8"));
const gitRecipe = file.provider === "e2b";
const { policy, workload } = runtimeTemplateDefinition(gitRecipe ? file.manifest : file);
const { alias, images, resources } = e2bTemplate(
  { spec: policy, manifest: workload },
  process.env.POCKETCODER_EGRESS_IMAGE,
  gitRecipe,
);
const connection = { apiUrl, apiKey: readFileSync(keyFile, "utf8").trim() };
if (!(await e2bTemplateBuild(alias, connection))) {
  const tag = gitRecipe ? `${e2bBuildTagPrefix(alias)}${randomBytes(12).toString("hex")}` : undefined;
  await Template.build(e2bTemplateRecipe(images, tag), alias, {
    ...connection,
    ...resources,
    ...(tag ? { tags: ["default", tag] } : {}),
    onBuildLogs: defaultBuildLogger({ minLevel: "warn" }),
  });
}
console.log(alias);
