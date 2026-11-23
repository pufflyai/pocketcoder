import type { E2bDriverOptions } from "@pstdio/pocketcoder-drivers";
import type { ServerConfig } from "./config";

export function e2bConfig(env: Record<string, string | undefined>) {
  const callback = env.POCKETCODER_WORKSPACE_SERVER_URL;
  if (!callback?.startsWith("https://")) throw new Error("E2B requires an HTTPS agent callback.");
  const apiKey = env.E2B_API_KEY;
  const template = env.POCKETCODER_E2B_TEMPLATE;
  const namespace = env.POCKETCODER_E2B_NAMESPACE;
  if (!apiKey || !template || !namespace || !/^[a-z0-9-]{1,100}$/.test(namespace))
    throw new Error("E2B requires E2B_API_KEY, POCKETCODER_E2B_TEMPLATE, and a unique POCKETCODER_E2B_NAMESPACE.");
  return { apiKey, template, namespace } satisfies Pick<E2bDriverOptions, "apiKey" | "template" | "namespace">;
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
    throw new Error("POCKETCODER_DRIVER=docker cannot use controller-archive storage");
  }
  if (driverKind === "kubernetes" && storageBackend === "filesystem") {
    throw new Error("POCKETCODER_STORAGE_BACKEND=filesystem cannot be used with Kubernetes");
  }
  if (driverKind === "docker" && secretProvider === "kubernetes") {
    throw new Error("POCKETCODER_DRIVER=docker cannot use the Kubernetes secret provider");
  }
  if (driverKind === "kubernetes" && secretProvider === "file") {
    throw new Error("POCKETCODER_SECRET_PROVIDER=file cannot be used with Kubernetes");
  }
  if (
    driverKind === "e2b" &&
    (!inputProjection || storageBackend !== "disabled" || secretProvider !== "disabled" || warmPools)
  )
    throw new Error("E2B requires an input projection and disabled persistence, mounted secrets, and warm pools.");
}
