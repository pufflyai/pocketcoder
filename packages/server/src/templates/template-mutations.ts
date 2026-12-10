import { createRoute, type OpenAPIHono } from "@hono/zod-openapi";
import {
  ApiError,
  ErrorEnvelopeSchema,
  GitTemplateRequestSchema,
  runtimeTemplateDefinition,
  TemplateListItemSchema,
  TemplatePublishRequestSchema,
  TemplateVersionParamsSchema,
} from "@pstdio/pocketcoder-contracts";
import type { Store } from "@pstdio/pocketcoder-runtime-core";
import { bodyLimit } from "hono/body-limit";
import { type AppEnv, requireScope } from "../http/middleware";
import { COMMON_ERROR_RESPONSES } from "../http/shared-routes";
import type { WorkspaceProvider } from "../workspaces/provider-operations";
import { type GitRecipeOptions, resolveGitRecipe } from "./git-recipe";
import { recipeItem, safeTemplateItem } from "./template-item";

export function registerTemplateMutations(
  app: OpenAPIHono<AppEnv>,
  store: Store,
  provider: WorkspaceProvider,
  egressImage?: string | null,
  gitRecipes?: GitRecipeOptions,
) {
  for (const path of ["/v1/templates", "/v1/templates/validate"]) {
    app.use(path, async (c, next) => {
      if (c.req.method === "POST") return requireScope("templates:write")(c, next);
      await next();
    });
    app.use(
      path,
      bodyLimit({
        maxSize: 1_048_576,
        onError: () => {
          throw new ApiError("request.body_too_large", "Template request exceeds 1048576 bytes.");
        },
      }),
    );
    app.use(path, async (c, next) => {
      if (c.req.method === "POST") {
        try {
          await c.req.json();
        } catch {
          throw new ApiError("validation.invalid", "Template request must be valid JSON.");
        }
      }
      await next();
    });
  }
  const content = { "application/json": { schema: TemplateListItemSchema } };
  const errors = {
    ...COMMON_ERROR_RESPONSES,
    409: {
      description: "Immutable template version conflict",
      content: { "application/json": { schema: ErrorEnvelopeSchema } },
    },
    413: {
      description: "Request body exceeds limit",
      content: { "application/json": { schema: ErrorEnvelopeSchema } },
    },
  };
  app.openapi(
    createRoute({
      method: "post",
      path: "/v1/templates",
      operationId: "publishTemplate",
      tags: ["Templates"],
      middleware: [requireScope("templates:write")] as const,
      request: { body: { required: true, content: { "application/json": { schema: TemplatePublishRequestSchema } } } },
      responses: {
        201: { description: "Template version published", content },
        200: { description: "Identical template version already exists", content },
        ...errors,
      },
    }),
    async (c) => {
      const request = c.req.valid("json");
      if ("git" in request) {
        const { manifest, recipe } = await resolveGitRecipe(store, c.get("principal"), request.git, gitRecipes);
        provider.validate({ manifest, spec: { ...runtimeTemplateDefinition(manifest).policy, recipe } });
        const result = await store.publishTemplate(c.get("keyId"), manifest, recipe);
        return c.json(safeTemplateItem(result.row, provider), result.created ? 201 : 200);
      }
      const definition = runtimeTemplateDefinition(request.manifest);
      const template = { spec: definition.policy, manifest: definition.workload };
      provider.validate(template);
      if (
        provider.summary(template).kind !== "rivet" &&
        definition.policy.network.mode === "restricted" &&
        !egressImage
      ) {
        throw new ApiError("validation.invalid", "Restricted templates require a configured POCKETCODER_EGRESS_IMAGE.");
      }
      const result = await store.publishTemplate(c.get("keyId"), request.manifest);
      return c.json(safeTemplateItem(result.row, provider), result.created ? 201 : 200);
    },
  );
  app.openapi(
    createRoute({
      method: "post",
      path: "/v1/templates/validate",
      operationId: "validateGitTemplate",
      tags: ["Templates"],
      middleware: [requireScope("templates:write")] as const,
      request: { body: { required: true, content: { "application/json": { schema: GitTemplateRequestSchema } } } },
      responses: {
        200: {
          description: "Resolved Git recipe without publishing it",
          content: { "application/json": { schema: TemplateListItemSchema.omit({ status: true }) } },
        },
        ...errors,
      },
    }),
    async (c) => {
      const { git } = c.req.valid("json");
      const { manifest, recipe } = await resolveGitRecipe(store, c.get("principal"), git, gitRecipes);
      const { digest, policy } = runtimeTemplateDefinition(manifest);
      return c.json(
        {
          name: manifest.metadata.name,
          version: manifest.spec.version,
          digest,
          description: manifest.metadata.description,
          ...(manifest.kind === "Template" ? {} : { kind: manifest.kind }),
          recipe: recipeItem(recipe, manifest),
          provider: provider.summary({ manifest, spec: { ...policy, recipe } }),
        },
        200,
      );
    },
  );
  app.openapi(
    createRoute({
      method: "delete",
      path: "/v1/templates/{name}/{version}",
      operationId: "retireTemplate",
      tags: ["Templates"],
      middleware: [requireScope("templates:write")] as const,
      request: { params: TemplateVersionParamsSchema },
      responses: {
        200: { description: "Template version retired; workspace snapshots preserved", content },
        404: {
          description: "Unknown template version",
          content: { "application/json": { schema: ErrorEnvelopeSchema } },
        },
        ...COMMON_ERROR_RESPONSES,
      },
    }),
    async (c) => {
      const { name, version } = c.req.valid("param");
      return c.json(safeTemplateItem(await store.retireTemplate(c.get("keyId"), name, version), provider), 200);
    },
  );
}
