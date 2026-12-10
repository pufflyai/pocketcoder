import type { ServerConfig } from "./config";
import { e2bConfig } from "./e2b-config";
import { rivetConfig } from "./rivet-config";

export function driverSettings(
  env: Record<string, string | undefined>,
): Pick<ServerConfig, "driverKind" | "e2b" | "rivet"> {
  const e2b = ["API_URL", "SANDBOX_URL", "NAMESPACE", "API_KEY_FILE"].some(
    (name) => env[`POCKETCODER_E2B_${name}`] !== undefined,
  )
    ? e2bConfig(env)
    : undefined;
  const rivet = ["ENDPOINT", "NAMESPACE", "POOL", "TOKEN_FILE"].some(
    (name) => env[`POCKETCODER_RIVET_${name}`] !== undefined,
  )
    ? rivetConfig(env)
    : undefined;
  if (e2b && rivet) return { driverKind: "hosted", e2b, rivet };
  if (e2b) return { driverKind: "e2b", e2b };
  if (rivet) return { driverKind: "rivet", rivet };
  return { driverKind: env.POCKETCODER_KUBERNETES_NAMESPACE ? "kubernetes" : "docker" };
}
