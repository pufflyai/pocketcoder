import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import {
  ApiError,
  TemplateListItemSchema,
  TemplateListQuerySchema,
  TemplatePageSchema,
} from "@pstdio/pocketcoder-contracts";
import type { Store } from "@pstdio/pocketcoder-runtime-core";
import { type AppEnv, requireScope } from "../http/middleware";
import { decodeStringCursor, encodeCursor } from "../http/pagination";
import { COMMON_ERROR_RESPONSES } from "../http/shared-routes";
import type { WorkspaceProvider } from "../workspaces/provider-operations";
import { templateAuthorized } from "../workspaces/service";
import type { GitRecipeOptions } from "./git-recipe";
import { safeTemplateItem } from "./template-item";
import { registerTemplateMutations } from "./template-mutations";
import { registerTemplateUsage } from "./template-usage";

export function registerCatalogRoutes({
  app,
  store,
  egressImage,
  provider,
  gitRecipes,
}: {
  app: OpenAPIHono<AppEnv>;
  store: Store;
  egressImage?: string | null;
  provider: WorkspaceProvider;
  gitRecipes?: GitRecipeOptions;
}) {
  registerTemplateMutations(app, store, provider, egressImage, gitRecipes);
  registerTemplateUsage(app, store);
  app.openapi(
    createRoute({
      method: "get",
      path: "/v1/templates",
      operationId: "listTemplates",
      tags: ["Templates"],
      middleware: [requireScope("templates:read")] as const,
      request: { query: TemplateListQuerySchema },
      responses: {
        200: {
          description: "Authorized template versions",
          content: {
            "application/json": {
              schema: TemplatePageSchema,
            },
          },
        },
        ...COMMON_ERROR_RESPONSES,
      },
    }),
    async (c) => {
      const principal = c.get("principal");
      const names = principal.templateNames.includes("*") ? null : principal.templateNames;
      const { cursor, limit } = c.req.valid("query");
      const after = decodeStringCursor("templates", cursor);
      const rows = (await store.listTemplates(names)).toSorted((left, right) => {
        const leftKey = `${left.name}\0${left.version}`;
        const rightKey = `${right.name}\0${right.version}`;
        return leftKey < rightKey ? -1 : Number(leftKey > rightKey);
      });
      const remaining = after ? rows.filter((row) => `${row.name}\0${row.version}` > after) : rows;
      const hasMore = remaining.length > limit;
      const items = remaining.slice(0, limit);
      const last = items.at(-1);
      return c.json(
        {
          items: items.map((row) => safeTemplateItem(row, provider)),
          next_cursor: hasMore && last ? encodeCursor("templates", `${last.name}\0${last.version}`) : null,
        },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/v1/templates/{name}",
      operationId: "getTemplate",
      tags: ["Templates"],
      middleware: [requireScope("templates:read")] as const,
      request: { params: z.object({ name: z.string() }) },
      responses: {
        200: {
          description: "Template versions and safe metadata",
          content: {
            "application/json": {
              schema: z.object({
                name: z.string(),
                versions: z.array(TemplateListItemSchema),
              }),
            },
          },
        },
        ...COMMON_ERROR_RESPONSES,
      },
    }),
    async (c) => {
      const principal = c.get("principal");
      const { name } = c.req.valid("param");
      if (!templateAuthorized(principal, name)) {
        throw new ApiError("template.not_found", `Unknown template: ${name}.`);
      }
      const rows = await store.listTemplates([name]);
      if (rows.length === 0) {
        throw new ApiError("template.not_found", `Unknown template: ${name}.`);
      }
      return c.json({ name, versions: rows.map((row) => safeTemplateItem(row, provider)) }, 200);
    },
  );

  // --- Workspaces ---
}
