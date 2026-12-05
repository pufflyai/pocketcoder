import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  type Command,
  classMethods,
  clientResources,
  helpCommands,
  type Job,
  type Route,
  routeRegistrations,
  workflowJobs,
} from "./sources";

async function sourceFiles(root: string, folder: string) {
  const files = await readdir(join(root, folder), { recursive: true });
  return files
    .filter((file) => file.endsWith(".ts") && !/\.test\.ts$|-child\.ts$|fixture/.test(file))
    .map((file) => join(folder, file))
    .sort();
}

async function git(root: string, args: string[]) {
  const child = Bun.spawn(["git", ...args], { cwd: root, stdout: "pipe" });
  return (await new Response(child.stdout).text()).trim();
}

async function json(path: string) {
  return Bun.file(path).json();
}

async function routes(root: string) {
  const found: Route[] = [];
  for (const folder of ["packages/server/src", "packages/manager/src"]) {
    for (const file of await sourceFiles(root, folder)) {
      found.push(...routeRegistrations(await Bun.file(join(root, file)).text(), file));
    }
  }
  return found;
}

// Prints yargs help without line wrapping and without exiting, so nested help can be read.
const helpScript = `const [entry, ...args] = process.argv.slice(1);
const { createCli } = await import(entry);
const help = await new Promise((done) => createCli(args).wrap(null).parse(args, {}, (_e, _a, out) => done(out)));
console.log(help);`;

async function help(root: string, path: string[]) {
  const entry = join(root, "packages/cli/src/command/command-tree.ts");
  const child = Bun.spawn(["bun", "--no-env-file", "-e", helpScript, entry, ...path, "--help"], {
    cwd: root,
    env: { ...process.env, NO_COLOR: "1" },
    stdout: "pipe",
  });
  return new Response(child.stdout).text();
}

async function commands(root: string) {
  const found: Command[] = [];
  let level = helpCommands(await help(root, []), "pocketcoder");
  while (level.length) {
    const nodes = await Promise.all(
      level.map(async (node) => ({ ...node, children: helpCommands(await help(root, node.path), "pocketcoder") })),
    );
    for (const node of nodes) {
      found.push({ command: `pcd ${node.path.join(" ")}`, description: node.description, leaf: !node.children.length });
    }
    level = nodes.flatMap((node) => node.children);
  }
  return found.sort((a, b) => a.command.localeCompare(b.command));
}

async function sdk(root: string) {
  const methods = new Map<string, string[]>();
  for (const file of await sourceFiles(root, "packages/sdk/src/resources")) {
    for (const [name, list] of classMethods(await Bun.file(join(root, file)).text())) methods.set(name, list);
  }
  const client = await Bun.file(join(root, "packages/sdk/src/client.ts")).text();
  return clientResources(client).map(({ property, className }) => ({
    resource: property,
    methods: methods.get(className) ?? [],
  }));
}

async function templates(root: string) {
  const found = [];
  for (const folder of ["examples/templates", "examples/workloads"]) {
    for (const file of (await readdir(join(root, folder))).filter((name) => name.endsWith(".json")).sort()) {
      const manifest = await json(join(root, folder, file));
      found.push({
        file: `${folder}/${file}`,
        apiVersion: manifest.apiVersion as string,
        name: manifest.metadata?.name as string,
      });
    }
  }
  return found;
}

async function extensions(root: string) {
  const folder = join(root, ".pstdio/extensions");
  const found = [];
  for (const name of (await readdir(folder)).sort()) {
    const extension = (await import(join(folder, name, "extension.ts"))).default;
    const ids = (list?: { id: string }[]) => (list ?? []).map((item) => item.id);
    found.push({
      extension: name,
      commands: ids(extension.commands),
      harnesses: ids(extension.harnesses),
      workspaceTypes: ids(extension.workspaceTypes),
    });
  }
  return found;
}

async function workflows(root: string) {
  const folder = join(root, ".github/workflows");
  const jobs: Job[] = [];
  for (const file of (await readdir(folder)).filter((name) => name.endsWith(".yml")).sort()) {
    jobs.push(...workflowJobs(basename(file), Bun.YAML.parse(await Bun.file(join(folder, file)).text()) as object));
  }
  return jobs;
}

async function tests(root: string) {
  const scripts: Record<string, string> = (await json(join(root, "package.json"))).scripts;
  const suite = scripts["test:all"]?.split("&&").map((part) => part.trim().replace(/^bun run /, "")) ?? [];
  const live = Object.keys(scripts).filter(
    (name) => !suite.includes(name) && /^(test:|example:e2e)/.test(name) && name !== "test:all",
  );
  return { suite, live: live.sort() };
}

export async function collect(root: string) {
  const imageRoles: string[] = [...(await import(join(root, "scripts/image-policy.ts"))).imageRoles];
  return {
    commit: await git(root, ["rev-parse", "HEAD"]),
    describe: await git(root, ["describe", "--tags", "--always"]),
    cli: (await json(join(root, "packages/cli/package.json"))).version as string,
    sdk: (await json(join(root, "packages/sdk/package.json"))).version as string,
    routes: await routes(root),
    commands: await commands(root),
    sdkResources: await sdk(root),
    templates: await templates(root),
    extensions: await extensions(root),
    imageRoles,
    deployTargets: (await readdir(join(root, "deploy"), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => `deploy/${entry.name}`)
      .sort(),
    workflows: await workflows(root),
    tests: await tests(root),
  };
}

export type Inventory = Awaited<ReturnType<typeof collect>>;
