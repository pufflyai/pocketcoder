import { readFileSync } from "node:fs";
import { runtimeTemplateDefinition } from "@pstdio/pocketcoder-contracts";
import { defaultBuildLogger, Template } from "e2b";
import { e2bTemplate, e2bTemplateReady, e2bTemplateRecipe } from "../src/e2b/template-recipe";

// Build the VM recipe for one rendered PocketCoder template on the self-hosted E2B API.
// Use the controller's E2B settings so the alias matches what the driver looks up.
const [templateFile] = process.argv.slice(2);
const { POCKETCODER_E2B_API_URL: apiUrl, POCKETCODER_E2B_API_KEY_FILE: keyFile } = process.env;
if (!templateFile || !apiUrl || !keyFile)
  throw new Error(
    "Usage: POCKETCODER_E2B_API_URL=... POCKETCODER_E2B_API_KEY_FILE=... [POCKETCODER_EGRESS_IMAGE=...] template:e2b <template.json>",
  );
const { policy, workload } = runtimeTemplateDefinition(JSON.parse(readFileSync(templateFile, "utf8")));
const { alias, images, resources } = e2bTemplate(
  { spec: policy, manifest: workload },
  process.env.POCKETCODER_EGRESS_IMAGE,
);
const connection = { apiUrl, apiKey: readFileSync(keyFile, "utf8").trim() };
if (await e2bTemplateReady(alias, connection)) {
  console.log(alias);
  process.exit(0);
}
await Template.build(e2bTemplateRecipe(images), alias, {
  ...connection,
  ...resources,
  onBuildLogs: defaultBuildLogger({ minLevel: "warn" }),
});
console.log(alias);
