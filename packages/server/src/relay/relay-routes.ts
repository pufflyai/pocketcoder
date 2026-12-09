import type { OpenAPIHono } from "@hono/zod-openapi";
import { attachmentUploadHandler } from "../attachments/attachments";
import { type AppEnv, requireScope } from "../http/middleware";
import type { WorkspaceProvider } from "../workspaces/provider-operations";
import { type RelayDeps, relayHandler } from "./relay";

export function registerRelayRoutes(app: OpenAPIHono<AppEnv>, deps: RelayDeps & { provider: WorkspaceProvider }) {
  app.put("/v1/workspaces/:id/attachments/:attachmentId", requireScope("attachments:write"), async (c) => {
    const workspace = deps.provider.checksAttachmentTemplate
      ? await deps.service.getOwned(c.get("principal"), c.req.param("id"))
      : undefined;
    deps.provider.require("attachments", workspace);
    return attachmentUploadHandler(deps)(c);
  });
  app.on(
    ["GET", "POST", "PUT", "PATCH", "DELETE"],
    "/v1/workspaces/:id/services/:service/*",
    requireScope("services:relay"),
    relayHandler(deps),
  );
}
