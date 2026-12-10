import { readFileSync } from "node:fs";
import type { E2bDriverOptions } from "@pstdio/pocketcoder-drivers";
import type { ServerConfig } from "./config";

function endpoint(env: Record<string, string | undefined>, name: string) {
  const value = env[name];
  if (!value) throw new Error(`E2B requires ${name}.`);
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new Error(`${name} must be an HTTP origin without credentials, a query string, or a fragment.`);
  return url.origin;
}

// The team key stays in a controller-only file. Workspaces never receive it.
export function e2bConfig(env: Record<string, string | undefined>) {
  // VMs cannot reach the Docker host alias, so the operator names the agent origin on their private network.
  if (!env.POCKETCODER_WORKSPACE_SERVER_URL) throw new Error("E2B requires POCKETCODER_WORKSPACE_SERVER_URL.");
  const apiUrl = endpoint(env, "POCKETCODER_E2B_API_URL");
  const sandboxUrl = endpoint(env, "POCKETCODER_E2B_SANDBOX_URL");
  const namespace = env.POCKETCODER_E2B_NAMESPACE;
  if (!namespace || !/^[a-z0-9-]{1,100}$/.test(namespace))
    throw new Error("E2B requires a unique POCKETCODER_E2B_NAMESPACE of lowercase letters, numbers, and hyphens.");
  const keyFile = env.POCKETCODER_E2B_API_KEY_FILE;
  if (!keyFile) throw new Error("E2B requires POCKETCODER_E2B_API_KEY_FILE.");
  const apiKey = readFileSync(keyFile, "utf8").trim();
  if (!apiKey) throw new Error("POCKETCODER_E2B_API_KEY_FILE does not contain an E2B team key.");
  return { apiKey, apiUrl, sandboxUrl, namespace } satisfies Pick<
    E2bDriverOptions,
    "apiKey" | "apiUrl" | "sandboxUrl" | "namespace"
  >;
}

export function assertCompatibleBackends(
  driverKind: ServerConfig["driverKind"],
  {
    storageBackend,
    secretProvider,
    inputProjection,
    warmPools,
  }: Pick<ServerConfig, "storageBackend" | "secretProvider"> & { inputProjection: boolean; warmPools: number },
): void {
  if (driverKind === "docker" && ["controller-archive", "kubernetes-shared"].includes(storageBackend)) {
    throw new Error("Docker cannot use `POCKETCODER_STORAGE_BACKEND=controller-archive` or Kubernetes shared storage");
  }
  if (driverKind === "kubernetes" && storageBackend === "filesystem") {
    throw new Error("POCKETCODER_STORAGE_BACKEND=filesystem cannot be used with Kubernetes");
  }
  if (driverKind === "docker" && secretProvider === "kubernetes") {
    throw new Error("Docker cannot use the Kubernetes secret provider");
  }
  if (driverKind === "kubernetes" && secretProvider === "file") {
    throw new Error("POCKETCODER_SECRET_PROVIDER=file cannot be used with Kubernetes");
  }
  // On E2B, filesystem storage only holds finite job outputs copied back from the VMs.
  if (
    (driverKind === "e2b" || driverKind === "hosted") &&
    (!inputProjection ||
      !["disabled", "filesystem"].includes(storageBackend) ||
      secretProvider !== "disabled" ||
      warmPools)
  )
    throw new Error(
      "E2B requires an input projection, disabled or filesystem storage, and no mounted secrets or warm pools.",
    );
  if (
    driverKind === "rivet" &&
    (inputProjection || storageBackend !== "disabled" || secretProvider !== "disabled" || warmPools)
  )
    throw new Error("Rivet requires disabled persistence, mounted secrets, input projection, and warm pools.");
}
