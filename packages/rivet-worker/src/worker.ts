// The PocketCoder Rivet worker. It connects out to the Rivet Engine and runs workspace actors.
// RIVET_ENDPOINT, RIVET_NAMESPACE and RIVET_POOL select the Engine pool.
import { readFileSync } from "node:fs";
import { setup } from "rivetkit";
import { workspace } from "./workspace-actor";

// The token comes from a mounted file, not the environment, so nothing the worker starts inherits it.
const token = readFileSync(process.env.RIVET_TOKEN_FILE ?? "/run/secrets/rivet/token", "utf8").trim();
const registry = setup({ use: { workspace }, token });

if (process.env.WORKER_HTTP_PORT) {
  await registry.startAndWait();
  const routes: Record<string, () => Response | Promise<Response>> = {
    "/health": () => registry.routes.health(),
    "/metrics": () => registry.routes.prometheusMetrics(),
  };
  Bun.serve({
    port: Number(process.env.WORKER_HTTP_PORT),
    fetch(request) {
      return routes[new URL(request.url).pathname]?.() ?? new Response(null, { status: 404 });
    },
  });
} else registry.start();
