import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  ApiError,
  ATTACH_EXEC_MAX_MS,
  ATTACH_FILE_MAX_BYTES,
  AttachRequestSchema,
} from "@pstdio/pocketcoder-contracts";
import type { Store, WorkspaceDriver, WorkspaceRow } from "@pstdio/pocketcoder-runtime-core";
import { type AppEnv, requireScope } from "../http/middleware";
import { workspaceActivity } from "../workspaces/idle-activity";
import type { WorkspaceService } from "../workspaces/service";
import { type AttachLeases, insideRoot } from "./attach-leases";

const bearer = (header: string | undefined) => (header?.startsWith("Bearer ") ? header.slice(7) : "");

// Issuing a lease needs the terminal permission: an attached agent can do what a terminal user can.
export function registerAttachLeaseRoutes(app: OpenAPIHono<AppEnv>, leases: AttachLeases, service: WorkspaceService) {
  const base = "/v1/workspaces/:id/attach-leases";
  const scope = requireScope("terminal:attach");
  app.post(base, scope, async (c) => {
    const workspace = await service.getOwned(c.get("principal"), c.req.param("id"));
    const body = await c.req.json().catch(() => null);
    return c.json(await leases.create(workspace, c.get("keyId"), body), 201);
  });
  app.get(`${base}/:leaseId`, scope, async (c) => {
    const workspace = await service.getOwned(c.get("principal"), c.req.param("id"));
    return c.json(await leases.get(workspace, c.req.param("leaseId")));
  });
  app.post(`${base}/:leaseId/revoke`, scope, async (c) => {
    const workspace = await service.getOwned(c.get("principal"), c.req.param("id"));
    return c.json(await leases.revoke(workspace, c.req.param("leaseId")));
  });
}

// The lease holder's endpoint. It is authenticated by the lease, not a machine key, so it is
// registered before machine authentication.
export function registerAttachRoute(
  app: OpenAPIHono<AppEnv>,
  leases: AttachLeases,
  driver: Pick<WorkspaceDriver, "workspaceTools">,
  store: Pick<Store, "updateWorkspace">,
) {
  app.post("/v1/attach", async (c) => {
    const parsed = AttachRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new ApiError("validation.invalid", "Invalid attach request.");
    const { lease, workspace } = await leases.authorize(bearer(c.req.header("authorization")), parsed.data.session);
    const operation = parsed.data.operation;
    if (operation.op === "describe") return c.json(leases.target(lease));
    if (operation.op === "release") {
      await leases.release(lease);
      return c.json(leases.target(lease));
    }
    const path = operation.op === "exec" ? operation.cwd : operation.path;
    if (!insideRoot(lease.root, path))
      throw new ApiError("validation.invalid", `Paths must stay inside the checkout ${lease.root}.`);
    if (operation.op === "exec")
      return c.json(
        await withAttachedActivity(store, workspace, lease.expiresAt, async () => {
          const tools = await toolsOf(driver, workspace);
          return reach(() =>
            tools.exec({
              command: operation.command,
              cwd: operation.cwd,
              env: operation.env,
              timeoutMs: operation.timeoutMs ?? ATTACH_EXEC_MAX_MS,
            }),
          );
        }),
      );
    const tools = await toolsOf(driver, workspace);
    await workspaceActivity(store, workspace).record();
    if (operation.op === "read") {
      const bytes = await reach(() => tools.read(operation.path));
      return c.json({ contentBase64: Buffer.from(bytes).toString("base64") });
    }
    const content = Buffer.from(operation.contentBase64, "base64");
    if (content.byteLength > ATTACH_FILE_MAX_BYTES)
      throw new ApiError("request.body_too_large", `Files are limited to ${ATTACH_FILE_MAX_BYTES} bytes.`);
    await reach(() => tools.write(operation.path, content));
    return c.json({});
  });
}

async function withAttachedActivity<T>(
  store: Pick<Store, "updateWorkspace">,
  workspace: WorkspaceRow,
  expiresAt: Date,
  work: () => Promise<T>,
) {
  const { intervalMs, record } = workspaceActivity(store, workspace);
  await record();
  const stopAt = Math.min(expiresAt.getTime(), workspace.deadlineAt.getTime());
  let pending: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (Date.now() >= stopAt) clearInterval(timer);
    else
      pending ??= record()
        .catch(() => {})
        .finally(() => {
          pending = undefined;
        });
  }, intervalMs);
  timer.unref();
  try {
    return await work();
  } finally {
    clearInterval(timer);
    await pending;
    if (Date.now() < stopAt) await record().catch(() => {});
  }
}

async function toolsOf(driver: Pick<WorkspaceDriver, "workspaceTools">, workspace: WorkspaceRow) {
  if (!driver.workspaceTools || !workspace.providerRef)
    throw new ApiError("operation.unsupported", "This provider cannot run attached tools.", { operation: "attach" });
  const ref = { kind: workspace.providerKind ?? "", id: "", ...workspace.providerRef };
  return reach(() => (driver.workspaceTools as NonNullable<WorkspaceDriver["workspaceTools"]>)(ref));
}

// A failed file or shell operation tells the agent what went wrong, such as a missing file.
async function reach<T>(work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError("relay.upstream_error", error instanceof Error ? error.message : String(error));
  }
}
