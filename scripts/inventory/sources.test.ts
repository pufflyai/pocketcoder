import { expect, test } from "bun:test";
import { classMethods, helpCommands, missingKeys, routeRegistrations, workflowJobs } from "./sources";

test("reads OpenAPI routes, loop routes, constant prefixes and plain Hono routes", () => {
  const text = `
  const base = "/v1/sessions/{sessionId}";
  app.openapi(createRoute({ method: "post", path: \`\${base}/requests\`, operationId: "submit" }), handler);
  for (const operation of ["cancel", "close"] as const) {
    app.openapi(createRoute({ method: "post", path: \`/v1/sessions/{sessionId}/\${operation}\`, operationId: \`\${operation}Session\` }), h);
  }
  app.get("/v1/workspaces/:id/terminal", handler);
  app.on(["GET", "PUT"], "/v1/workspaces/:id/services/:service/*", relay);
  app.all("/v1/agent/*", (c) => c.notFound());
  app.get(
    "/v1/sessions/:sessionId/events",
    handler,
  );`;

  expect(routeRegistrations(text, "packages/server/src/sessions/routes.ts")).toEqual([
    {
      surface: "controller",
      method: "POST",
      path: "/v1/sessions/{sessionId}/requests",
      operationId: "submit",
      file: "packages/server/src/sessions/routes.ts",
    },
    expect.objectContaining({ path: "/v1/sessions/{sessionId}/cancel", operationId: "cancelSession" }),
    expect.objectContaining({ path: "/v1/sessions/{sessionId}/close", operationId: "closeSession" }),
    expect.objectContaining({ method: "GET", path: "/v1/workspaces/{id}/terminal" }),
    expect.objectContaining({ method: "GET", path: "/v1/workspaces/{id}/services/{service}/*" }),
    expect.objectContaining({ method: "PUT", path: "/v1/workspaces/{id}/services/{service}/*" }),
    expect.objectContaining({ method: "GET", path: "/v1/sessions/{sessionId}/events" }),
  ]);
});

test("names the private surfaces that serve a route", () => {
  const surface = (file: string) => routeRegistrations('app.get("/v1/x", h);', file)[0]?.surface;

  expect(surface("packages/server/src/administration/local-admin.ts")).toBe("admin socket");
  expect(surface("packages/server/src/control-channel/agent-app.ts")).toBe("agent");
  expect(surface("packages/manager/src/app.ts")).toBe("manager");
  expect(surface("packages/server/src/previews/previews.ts")).toBe("controller");
});

test("reads unwrapped yargs help without usage placeholders or aliases", () => {
  const help = [
    "pocketcoder templates <command>",
    "",
    "Commands:",
    "  pocketcoder templates render <manifest>  Render one template",
    "  pocketcoder templates list  List templates  [aliases: ls]",
    "",
    "Options:",
    "  --help  Show help",
  ].join("\n");

  expect(helpCommands(help, "pocketcoder")).toEqual([
    { path: ["templates", "render"], description: "Render one template" },
    { path: ["templates", "list"], description: "List templates" },
  ]);
  expect(helpCommands("pocketcoder doctor\n\nOptions:\n  --help", "pocketcoder")).toEqual([]);
});

test("lists public SDK methods, including inherited ones", () => {
  const text = `
class CursorApi<T> {
  constructor(private readonly transport: Transport) {}
  async list(id: string) {}
}

export class OutputsApi extends CursorApi<Output> {
  private readonly binary: Transport;
  async download(id: string) {}
  async *all() {}
  private request<T>(path: string) {}
}`;

  expect(classMethods(text).get("OutputsApi")).toEqual(["list", "download", "all"]);
});

test("lists workflow jobs with their triggers", () => {
  expect(workflowJobs("ci.yml", { on: { pull_request: {}, push: {} }, jobs: { plan: {}, checks: {} } })).toEqual([
    { workflow: "ci.yml", triggers: ["pull_request", "push"], job: "plan" },
    { workflow: "ci.yml", triggers: ["pull_request", "push"], job: "checks" },
  ]);
});

test("reports inventory keys the migration doc does not name", () => {
  expect(missingKeys(["GET /v1/sessions", "pcd doctor"], "| `GET /v1/sessions` | pcd doctor |")).toEqual([
    "pcd doctor",
  ]);
});
