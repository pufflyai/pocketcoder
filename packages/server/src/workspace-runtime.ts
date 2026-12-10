import { digestOpaque, generateOpaqueSecret } from "@pstdio/pocketcoder-auth";
import { WarmPoolManager } from "@pstdio/pocketcoder-runtime-core";
import type { BuildDeps } from "./app";
import type { Hub } from "./control-channel/hub";
import { PoolConnectionHub } from "./control-channel/pool-ws";
import { composeCheckpointRuntime } from "./persistence/checkpoint-runtime";
import { disposableSourceRuntime } from "./persistence/source-runtime";
import { createIssuerClient } from "./secrets/issuer-client";
import { createWorkspaceLeaseService } from "./secrets/lease-service";
import { controllerVault } from "./secrets/secret-vault";

export function workspaceSecretFactory(pepper: string) {
  return { generate: generateOpaqueSecret, digest: (secret: string) => digestOpaque(pepper, secret) };
}

export function composeWorkspaceRuntime(deps: BuildDeps, hub: Hub) {
  const vault = controllerVault(deps.store, deps);
  const workspaceLeases = createWorkspaceLeaseService({
    store: deps.store,
    vault,
    clusterLocalIssuers: deps.clusterLocalIssuers,
    issuer: deps.issuerClient ?? createIssuerClient(),
    admissionFenced: () => deps.maintenance?.fenced ?? false,
  });
  const checkpointRuntime = composeCheckpointRuntime(
    deps.store,
    hub,
    deps.driver,
    deps.storageDriver,
    deps.checkpointTransferOptions,
  );
  const { checkpointTransfers } = checkpointRuntime;
  const transferRuntime = checkpointRuntime.transferRuntime ?? sourceRuntime(deps);
  return { workspaceLeases, workspaceIssuer: Boolean(vault), checkpointTransfers, transferRuntime };
}

function sourceRuntime(deps: BuildDeps) {
  if (deps.storageDriver) return;
  const kind = deps.driver.kind;
  if (kind === "docker" || kind === "kubernetes") return disposableSourceRuntime(kind);
}

export function composeWarmPool(
  deps: BuildDeps,
  secrets: ReturnType<typeof workspaceSecretFactory>,
  log: (message: string) => void,
) {
  const poolHub = new PoolConnectionHub();
  const warmPool = deps.warmPools
    ? new WarmPoolManager({
        store: deps.store,
        driver: deps.driver,
        connections: poolHub,
        secrets,
        workspaceServerUrl: deps.workspaceServerUrl,
        pools: deps.warmPools,
        onError: (context, error) => log(`${context}: ${String(error)}`),
      })
    : undefined;
  return { poolHub, warmPool };
}
