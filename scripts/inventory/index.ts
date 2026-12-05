// Lists the shipped PocketCoder surfaces of one checkout: routes, CLI commands, SDK
// methods, templates, extension commands, image roles, CI jobs and root test commands.
//
//   bun scripts/inventory/index.ts [checkout] [--json] [--openapi <file|url>] [--check <doc>]
//
// --openapi compares the route scan with a running controller's /v1/openapi.json.
// --check lists every inventory key that the migration doc does not name in backticks.
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { collect, type Inventory } from "./collect";
import { missingKeys } from "./sources";

const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  allowPositionals: true,
  options: { json: { type: "boolean" }, openapi: { type: "string" }, check: { type: "string" } },
});

function inventoryKeys(inventory: Inventory) {
  return [
    ...inventory.routes.map((route) => `${route.method} ${route.path}`),
    ...inventory.commands.filter((command) => command.leaf).map((command) => command.command),
    ...inventory.sdkResources.flatMap(({ resource, methods }) =>
      methods.map((method) => `client.${resource}.${method}`),
    ),
    ...inventory.templates.map((template) => template.file),
    ...inventory.extensions.flatMap(({ extension, commands }) => commands.map((id) => `${extension}:${id}`)),
    ...inventory.workflows.map((job) => `${job.workflow}:${job.job}`),
    ...inventory.tests.suite,
  ];
}

async function openapiOperations(source: string) {
  const document = source.startsWith("http") ? await (await fetch(source)).json() : await Bun.file(source).json();
  const paths: Record<string, Record<string, unknown>> = document.paths;
  return Object.entries(paths).flatMap(([path, operations]) =>
    Object.keys(operations).map((method) => `${method.toUpperCase()} ${path}`),
  );
}

function table(header: string[], rows: string[][]) {
  return [
    `| ${header.join(" | ")} |`,
    `|${header.map(() => "---").join("|")}|`,
    ...rows.map((row) => `| ${row.join(" | ")} |`),
  ];
}

const code = (value: string) => `\`${value}\``;

function render(inventory: Inventory) {
  const leaves = inventory.commands.filter((command) => command.leaf);
  const methods = inventory.sdkResources.flatMap((resource) => resource.methods);
  const extensionCommands = inventory.extensions.flatMap((extension) => extension.commands);
  const workflowFiles = [...new Set(inventory.workflows.map((job) => job.workflow))];
  const openapi = inventory.routes.filter((route) => route.operationId);
  return [
    `# Shipped surface inventory`,
    "",
    `Commit ${code(inventory.commit)} (${inventory.describe}). CLI ${inventory.cli}, SDK ${inventory.sdk}.`,
    "",
    `## Routes (${inventory.routes.length}, ${openapi.length} in OpenAPI)`,
    "",
    ...table(
      ["Surface", "Route", "Operation", "File"],
      inventory.routes.map((route) => [
        route.surface,
        code(`${route.method} ${route.path}`),
        route.operationId ?? "",
        route.file,
      ]),
    ),
    "",
    `## CLI commands (${leaves.length})`,
    "",
    ...table(
      ["Command", "Description"],
      leaves.map((command) => [code(command.command), command.description]),
    ),
    "",
    `## SDK resources (${inventory.sdkResources.length} resources, ${methods.length} methods)`,
    "",
    ...table(
      ["Resource", "Methods"],
      inventory.sdkResources.map(({ resource, methods }) => [code(`client.${resource}`), methods.join(", ")]),
    ),
    "",
    `## Templates (${inventory.templates.length})`,
    "",
    ...table(
      ["File", "Name", "Format"],
      inventory.templates.map((template) => [code(template.file), template.name, template.apiVersion]),
    ),
    "",
    `## Extension commands (${extensionCommands.length})`,
    "",
    ...table(
      ["Extension", "Commands", "Harnesses", "Workspace types"],
      inventory.extensions.map((extension) => [
        extension.extension,
        extension.commands.join(", "),
        extension.harnesses.join(", "),
        extension.workspaceTypes.join(", "),
      ]),
    ),
    "",
    `## Deployment roles`,
    "",
    `Image roles: ${inventory.imageRoles.join(", ")}. Deploy targets: ${inventory.deployTargets.join(", ")}.`,
    "",
    `## Workflows (${workflowFiles.length} workflows, ${inventory.workflows.length} jobs)`,
    "",
    ...table(
      ["Workflow", "Triggers", "Jobs"],
      workflowFiles.map((file) => {
        const jobs = inventory.workflows.filter((job) => job.workflow === file);
        return [code(file), jobs[0]?.triggers.join(", ") ?? "", jobs.map((job) => job.job).join(", ")];
      }),
    ),
    "",
    `## Root test commands (${inventory.tests.suite.length} in test:all)`,
    "",
    `In test:all: ${inventory.tests.suite.join(", ")}.`,
    "",
    `Run separately: ${inventory.tests.live.join(", ")}.`,
    "",
  ].join("\n");
}

if (import.meta.main) {
  const inventory = await collect(resolve(positionals[0] ?? "."));
  if (values.json) console.log(JSON.stringify(inventory, null, 2));
  else console.log(render(inventory));
  if (values.openapi) {
    const running = await openapiOperations(values.openapi);
    const scanned = inventory.routes.filter((route) => route.operationId).map((r) => `${r.method} ${r.path}`);
    console.error(`OpenAPI only: ${running.filter((key) => !scanned.includes(key)).join(", ") || "none"}`);
    console.error(`Scan only: ${scanned.filter((key) => !running.includes(key)).join(", ") || "none"}`);
  }
  if (values.check) {
    const missing = missingKeys(inventoryKeys(inventory), await Bun.file(values.check).text());
    console.error(
      missing.length ? `Not in ${values.check}:\n${missing.join("\n")}` : `${values.check} names every key`,
    );
    if (missing.length) process.exitCode = 1;
  }
}
