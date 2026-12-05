// Pure parsers for the shipped-surface inventory. They read source text so the same
// code works on any released checkout without starting its controller.

export type Route = { surface: string; method: string; path: string; operationId?: string; file: string };
export type Command = { command: string; description: string; leaf: boolean };
export type Job = { workflow: string; triggers: string[]; job: string };

const plainRoute = /\bapp\.(get|post|put|patch|delete|on)\(\s*(?:\[([^\]]*)\],\s*)?(["'`])(\/[^"'`]*)\3/g;

// Paths may use a string constant or a loop variable from the same file, such as
// `${base}/requests` or `/v1/account/${kind}` inside `for (const kind of ["suspend", "resume"])`.
function expandPath(path: string, text: string): string[] {
  const name = path.match(/\$\{(\w+)\}/)?.[1];
  if (!name) return [path.replace(/:(\w+)/g, "{$1}")];
  const constant = text.match(new RegExp(`const ${name} = ["'\`]([^"'\`$]+)["'\`]`))?.[1];
  const loop = text.match(new RegExp(`for \\(const ${name} of \\[([^\\]]+)\\]`))?.[1];
  const values = constant ? [constant] : (loop?.match(/[\w-]+/g) ?? [`{${name}}`]);
  return values.flatMap((value) => expandPath(path.replace(`\${${name}}`, value), text));
}

// Plain Hono routes in these folders are served on the private admin socket, not the public API.
function surfaceOf(file: string, openapi: boolean) {
  if (file.startsWith("packages/manager/")) return "manager";
  if (file.includes("/control-channel/")) return "agent";
  if (!openapi && /\/(administration|backup)\//.test(file)) return "admin socket";
  return "controller";
}

export function routeRegistrations(text: string, file: string) {
  const routes: Route[] = [];
  for (const match of text.matchAll(/createRoute\(\{/g)) {
    const head = text.slice(match.index, match.index + 600);
    const method = head.match(/method:\s*"(\w+)"/)?.[1];
    const path = head.match(/path:\s*(["'`])([^"'`]+)\1/)?.[2];
    const operationId = head.match(/operationId:\s*(["'`])([^"'`]+)\1/)?.[2] ?? "";
    if (!method || !path) continue;
    // A route declared in a loop expands its path and operation ID over the same values.
    const operationIds = expandPath(operationId, text);
    expandPath(path, text).forEach((expanded, index) => {
      routes.push({
        surface: surfaceOf(file, true),
        method: method.toUpperCase(),
        path: expanded,
        operationId: operationIds[index] ?? operationId,
        file,
      });
    });
  }
  for (const match of text.matchAll(plainRoute)) {
    const [whole, verb = "", methods, , path = ""] = match;
    // Catch-all guards only return 404 for internal prefixes; they are not operations.
    if (text.slice(match.index + whole.length, match.index + whole.length + 40).includes("notFound()")) continue;
    const list = methods ? methods.replace(/["'\s]/g, "").split(",") : [verb.toUpperCase()];
    for (const method of list) {
      for (const expanded of expandPath(path, text)) {
        routes.push({ surface: surfaceOf(file, false), method, path: expanded, file });
      }
    }
  }
  return routes;
}

// Reads yargs help printed with `.wrap(null)`, so each command is on one line.
export function helpCommands(help: string, scriptName: string) {
  const section = help.split(/\n\s*\n/).find((block) => block.startsWith("Commands:"));
  if (!section) return [];
  return section
    .split("\n")
    .slice(1)
    .map((line) => line.trim().match(new RegExp(`^${scriptName} (.+?)(?:\\s{2,}(.*))?$`)))
    .filter((match) => match !== null)
    .map(([, usage = "", description = ""]) => ({
      path: usage.split(" ").filter((word) => !/^[<[]/.test(word)),
      description: description.replace(/\s*\[(aliases|default)[^\]]*\]/g, "").trim(),
    }));
}

export function clientResources(text: string) {
  return [...text.matchAll(/^\s+readonly (\w+): (\w+);/gm)].map(([, property = "", className = ""]) => ({
    property,
    className,
  }));
}

// Includes inherited methods from a base class in the same text, such as a shared cursor reader.
export function classMethods(text: string) {
  const classes = new Map<string, { parent?: string; methods: string[] }>();
  for (const [, name = "", parent, body = ""] of text.matchAll(
    /^(?:export )?class (\w+)(?:<[^>]*>)?(?: extends (\w+)(?:<[^>]*>)?)? \{([\s\S]*?)^\}/gm,
  )) {
    const methods = [...body.matchAll(/^ {2}(?:async\s+)?\*?([a-zA-Z]\w*)\s*(?:<[^\n]*>)?\(/gm)]
      .map(([, method = ""]) => method)
      .filter((method) => method !== "constructor");
    classes.set(name, { parent, methods });
  }
  const all = (name: string): string[] => {
    const found = classes.get(name);
    return found ? [...(found.parent ? all(found.parent) : []), ...found.methods] : [];
  };
  return new Map([...classes.keys()].map((name) => [name, all(name)]));
}

export function workflowJobs(file: string, workflow: { on?: unknown; jobs?: Record<string, unknown> }) {
  const on = workflow.on;
  // `on` may be one event name, a list of names, or a map of events to settings.
  const triggers = on && typeof on === "object" && !Array.isArray(on) ? Object.keys(on) : [on].flat().map(String);
  return Object.keys(workflow.jobs ?? {}).map((job) => ({ workflow: file, triggers, job }));
}

// Every inventory item has one key; the migration doc must name each key in backticks.
export function missingKeys(keys: string[], doc: string) {
  return keys.filter((key) => !doc.includes(`\`${key}\``));
}
