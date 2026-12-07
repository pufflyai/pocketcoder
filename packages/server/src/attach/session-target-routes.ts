import type { OpenAPIHono } from "@hono/zod-openapi";
import { ApiError, SessionTargetCallSchema } from "@pstdio/pocketcoder-contracts";
import type { Store } from "@pstdio/pocketcoder-runtime-core";
import type { Hono } from "hono";
import { type AppEnv, requireScope } from "../http/middleware";
import type { SessionTargets } from "./session-targets";

// Attach, show and detach a managed session's target. Reading the session with the caller's key
// first gives another tenant the same 404 as a session that does not exist.
export function registerSessionTargetRoutes(
  app: OpenAPIHono<AppEnv>,
  store: Store,
  targets: SessionTargets,
  configured: boolean,
) {
  const path = "/v1/sessions/:sessionId/target";
  app.put(path, requireScope("sessions:write"), async (c) => {
    if (!configured)
      throw new ApiError("operation.unsupported", "This controller has no attach targets.", { operation: "attach" });
    const session = await store.managed.sessions.get(c.get("keyId"), c.req.param("sessionId"));
    if (session.state === "closed") throw new ApiError("session.closed", "Session is closed.");
    const body = await c.req.json().catch(() => null);
    return c.json(await targets.attach(c.get("principal").id, session.sessionId, body));
  });
  app.get(path, requireScope("sessions:read"), async (c) => {
    const session = await store.managed.sessions.get(c.get("keyId"), c.req.param("sessionId"));
    return c.json(await targets.get(c.get("principal").id, session.sessionId));
  });
  app.delete(path, requireScope("sessions:write"), async (c) => {
    const session = await store.managed.sessions.get(c.get("keyId"), c.req.param("sessionId"));
    return c.json(await targets.detach(c.get("principal").id, session.sessionId));
  });
}

// A producer's tool call, on the workspace-facing listener. The per-turn grant authenticates it.
export function registerSessionTargetAgentRoute(app: Hono<AppEnv>, targets: SessionTargets) {
  app.post("/v1/agent/targets/:sessionId", async (c) => {
    const parsed = SessionTargetCallSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new ApiError("validation.invalid", "Invalid target call.");
    const header = c.req.header("authorization") ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    return c.json(await targets.forward(token, c.req.param("sessionId"), parsed.data.operation));
  });
}
