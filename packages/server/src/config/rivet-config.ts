import { readFileSync } from "node:fs";
import type { RivetDriverOptions } from "@pstdio/pocketcoder-drivers";

function required(env: Record<string, string | undefined>, name: string) {
  const value = env[name];
  if (!value) throw new Error(`Rivet requires ${name}.`);
  return value;
}

// The namespace-scoped client token stays in a controller-only file. Workspaces never receive it.
export function rivetConfig(env: Record<string, string | undefined>) {
  // Actors dial the controller from the worker's network, so the operator names the agent origin.
  required(env, "POCKETCODER_WORKSPACE_SERVER_URL");
  const url = new URL(required(env, "POCKETCODER_RIVET_ENDPOINT"));
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new Error(
      "POCKETCODER_RIVET_ENDPOINT must be an HTTP origin without credentials, a query string, or a fragment.",
    );
  const namespace = required(env, "POCKETCODER_RIVET_NAMESPACE");
  const pool = required(env, "POCKETCODER_RIVET_POOL");
  const tokenFile = required(env, "POCKETCODER_RIVET_TOKEN_FILE");
  // Read on every call: the operator replaces the one-day token in place.
  const token = () => {
    const value = readFileSync(tokenFile, "utf8").trim();
    if (!value) throw new Error("POCKETCODER_RIVET_TOKEN_FILE does not contain a Rivet client token.");
    return value;
  };
  token();
  return { endpoint: url.origin, namespace, pool, token } satisfies RivetDriverOptions;
}
