import { OpenAPIHono } from "@hono/zod-openapi";
import { issueMachineKey } from "@pstdio/pocketcoder-auth";
import { ApiError } from "@pstdio/pocketcoder-contracts";
import { createTestStoreFactory } from "@pstdio/pocketcoder-db/testing";
import { FakeDriver, fixtureTemplateEcho } from "@pstdio/pocketcoder-testkit";
import { type AppEnv, errorHandler, machineAuth, requestId } from "../http/middleware";
import { createStructuredLogger } from "../observability/observability";
import { workspaceProvider } from "../workspaces/provider-operations";
import { registerCatalogRoutes } from "./catalog-routes";
import type { GitRecipeOptions } from "./git-recipe";

export function createTemplateMutationFixture() {
  // Each test file owns its PostgreSQL pools and reset hooks.
  const createStore = createTestStoreFactory();
  return async function templateMutationFixture(
    scopes = ["templates:write"],
    names = ["fixture-echo"],
    keyNames = names,
    egressImage?: string,
    gitRecipes?: GitRecipeOptions,
  ) {
    const store = await createStore();
    const principal = await store.createPrincipal("publisher", scopes, names);
    const key = issueMachineKey("template-test");
    await store.insertMachineKey({
      id: key.id,
      principalId: principal.id,
      secretDigest: key.secretDigest,
      scopes,
      templateNames: keyNames,
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
      revokedAt: null,
      lastUsedAt: null,
    });
    const app = new OpenAPIHono<AppEnv>({
      defaultHook(result) {
        if (!result.success) throw new ApiError("validation.invalid", "Invalid template request.");
      },
    });
    app.use("*", requestId);
    app.onError(errorHandler(createStructuredLogger(() => {})));
    app.use("/v1/*", machineAuth(store, "template-test"));
    registerCatalogRoutes({ app, store, egressImage, gitRecipes, provider: workspaceProvider(new FakeDriver()) });
    const request = (path: string, init: RequestInit = {}) =>
      app.request(path, {
        ...init,
        headers: { authorization: `Bearer ${key.token}`, "content-type": "application/json" },
      });
    const publish = (manifest: unknown = fixtureTemplateEcho().manifest) =>
      request("/v1/templates", { method: "POST", body: JSON.stringify({ manifest }) });
    return { app, store, principal, key, request, publish };
  };
}
