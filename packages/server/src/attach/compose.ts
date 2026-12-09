// Attachments between controllers. As a target, this controller issues leases for its workspaces
// and runs the lease holder's tool calls. As an agent controller, it keeps its sessions' targets
// and forwards their producers' tool calls.
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Store, WorkspaceDriver } from "@pstdio/pocketcoder-runtime-core";
import type { Hono } from "hono";
import type { AppEnv } from "../http/middleware";
import { type Maintenance, maintenanceGate } from "../maintenance/maintenance";
import type { WorkspaceService } from "../workspaces/service";
import { attachLeases } from "./attach-leases";
import { registerAttachLeaseRoutes, registerAttachRoute } from "./attach-routes";
import { registerSessionTargetAgentRoute, registerSessionTargetRoutes } from "./session-target-routes";
import { sessionTargets } from "./session-targets";

export function composeAttach(
  deps: {
    store: Store;
    pepper: string;
    driver: Pick<WorkspaceDriver, "workspaceTools">;
    attachTargets?: Record<string, string>;
    eventSigningKey?: string;
    maintenance?: Maintenance;
    workspaceServerUrl: string;
  },
  service: WorkspaceService,
) {
  const controllers = deps.attachTargets ?? {};
  const leases = attachLeases({ store: deps.store, pepper: deps.pepper });
  const targets = sessionTargets({
    store: deps.store,
    controllers,
    signingKey: deps.eventSigningKey ?? deps.pepper,
    agentUrl: deps.workspaceServerUrl,
  });
  return {
    targets,
    // Authenticated by an attach lease, not a machine key, so registered before machine authentication.
    registerHolder(app: OpenAPIHono<AppEnv>) {
      if (deps.maintenance) app.use("/v1/attach", maintenanceGate(deps.maintenance));
      registerAttachRoute(app, leases, deps.driver, deps.store);
    },
    register(app: OpenAPIHono<AppEnv>) {
      registerAttachLeaseRoutes(app, leases, service);
      registerSessionTargetRoutes(app, deps.store, targets, Object.keys(controllers).length > 0);
    },
    registerAgent: (app: Hono<AppEnv>) => registerSessionTargetAgentRoute(app, targets),
  };
}
