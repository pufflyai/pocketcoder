import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import {
  ApiError,
  CursorQuerySchema,
  hasScope,
  TemplateUsageKindSchema,
  TemplateUsagePageSchema,
  TemplateVersionParamsSchema,
} from "@pstdio/pocketcoder-contracts";
import type { TemplateStore } from "@pstdio/pocketcoder-runtime-core";
import { type AppEnv, requireScope } from "../http/middleware";
import { decodeStringCursor, encodeCursor } from "../http/pagination";
import { COMMON_ERROR_RESPONSES } from "../http/shared-routes";
import { templateAuthorized } from "../workspaces/service";

export function registerTemplateUsage(app: OpenAPIHono<AppEnv>, store: TemplateStore) {
  app.openapi(
    createRoute({
      method: "get",
      path: "/v1/templates/{name}/{version}/usage",
      tags: ["Templates"],
      operationId: "listTemplateUsage",
      middleware: [requireScope("templates:read")] as const,
      request: {
        params: TemplateVersionParamsSchema,
        query: CursorQuerySchema(200, 50).extend({ kind: TemplateUsageKindSchema.optional() }),
      },
      responses: {
        200: {
          description: "Sessions or workloads using this template version",
          content: { "application/json": { schema: TemplateUsagePageSchema } },
        },
        ...COMMON_ERROR_RESPONSES,
      },
    }),
    async (c) => {
      const principal = c.get("principal");
      const { name, version } = c.req.valid("param");
      const template = templateAuthorized(principal, name) ? await store.getTemplate(name, version) : null;
      if (!template) throw new ApiError("template.version_not_found", "Unknown template version.");
      const query = c.req.valid("query");
      const kind = query.kind ?? (template.manifest?.kind === "agent" ? "session" : "workload");
      const scope = kind === "session" ? "sessions:read" : "workspaces:read";
      if (!hasScope(c.get("scopes"), scope))
        throw new ApiError("auth.missing_scope", `This operation requires ${scope}.`);
      const cursorScope = `template-usage/${template.digest}/${kind}`;
      const after = decodeStringCursor(cursorScope, query.cursor);
      if (after && !z.uuid().safeParse(after).success)
        throw new ApiError("validation.invalid", "Invalid pagination cursor.");
      const rows = await store.listTemplateUsage(principal.id, template, {
        kind,
        templateNames: principal.templateNames,
        after,
        limit: query.limit + 1,
      });
      const items = rows.slice(0, query.limit);
      const last = items.at(-1);
      return c.json(
        {
          items,
          next_cursor: rows.length > query.limit && last ? encodeCursor(cursorScope, last.id) : null,
        },
        200,
      );
    },
  );
}
