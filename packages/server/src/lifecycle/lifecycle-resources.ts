import { readFileSync } from "node:fs";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { type DatabaseOpenOptions, DatabaseStore } from "@pstdio/pocketcoder-db";
import {
  type AccountPurgeReader,
  createAccountPurgeReader,
  loadAccountPurgeReader,
  loadOffNodeConfig,
  type OffNode,
} from "@pstdio/pocketcoder-db/off-node";
import {
  DockerDriver,
  dockerStorageReclaim,
  E2bDriver,
  FileSecretResolver,
  FilesystemStorageDriver,
  KubernetesDriver,
  KubernetesSecretResolver,
  KubernetesSharedStorage,
  type RegistryResolver,
  RivetDriver,
  resolveE2bRecipeProvider,
} from "@pstdio/pocketcoder-drivers";
import {
  type DiscoveredProvider,
  loadTemplateDir,
  type RuntimeMetrics,
  reconcilePersistence,
  reconcileProviders,
  type Store,
  type WorkspaceDriver,
  type WorkspaceOperationRow,
} from "@pstdio/pocketcoder-runtime-core";
import { openControllerStore } from "../bootstrap/controller-store";
import type { ServerConfig } from "../config/config";
import { AccountPurgeRequiredError } from "../maintenance/account-purge";
import { loadPurgeState } from "../maintenance/purge-state";
import type { CheckpointTransferService } from "../persistence/checkpoint-transfer";
import { createIssuerClient } from "../secrets/issuer-client";
import type { GitRecipeOptions } from "../templates/git-recipe";
import { gceDeletionLookup } from "./gce-deletion";
import { hostedWorkspaceDriver, templateProviderKind } from "./hosted-workspace-driver";
import { dockerInputProjectionOptions, kubernetesInputSource } from "./input-storage-config";
import type { ServerLog } from "./lifecycle";

async function initializeStore(
  config: ServerConfig,
  log: ServerLog,
  offNode?: OffNode,
  beforeOpen?: DatabaseOpenOptions["beforeOpen"],
) {
  if (config.store.kind === "postgres") {
    const { databaseUrl, databaseSchema } = config.store;
    const store = await DatabaseStore.openPostgres({
      url: databaseUrl,
      schema: databaseSchema,
      journalDir: config.journalDir ?? undefined,
    });
    log(`store: postgres (schema ${databaseSchema})`);
    return store;
  }
  const store = await DatabaseStore.openPGlite(config.dataDir, {
    ...(config.journalDir ? { journalDir: config.journalDir } : {}),
    ...(offNode ? { acknowledgeJournal: offNode.journal.acknowledge } : {}),
    ...(beforeOpen ? { beforeOpen } : {}),
  });
  await store.init();
  log(`store: pglite (${config.dataDir})`);
  return store;
}

export async function loadConfiguredTemplates(store: Store, config: ServerConfig, log: ServerLog): Promise<void> {
  if (!config.templateDir) return;
  const result = await loadTemplateDir(store, config.templateDir, ({ workload, policy }) => {
    if ((config.e2b || config.rivet) && !workload)
      throw new Error("apiVersion must be pocketcoder.dev/v1 for hosted templates.");
    const kind = templateProviderKind({ manifest: workload, spec: policy });
    if (config.e2b && config.rivet && !kind)
      throw new Error("kind must be agent or workload on a controller serving both runtimes.");
    if ((kind === "rivet" && !config.rivet) || (kind === "e2b" && !config.e2b))
      throw new Error(`This template requires the ${kind} runtime.`);
  });
  for (const row of result.loaded) {
    log(`template loaded: ${row.name}@${row.version} (${row.digest.slice(0, 19)}...)`);
  }
  for (const error of result.errors) {
    console.error(`[pocketcoder-server] template error in ${error.file}: ${error.message}`);
  }
  if (result.errors.length > 0) {
    throw new Error("refusing to start with invalid template files");
  }
}

export async function requireEgressImageForRestrictedTemplates(store: Store, config: ServerConfig) {
  const restricted = (await store.listTemplates(null)).some((template) => {
    const provider = template.spec.recipe?.provider;
    const kind = templateProviderKind(template);
    if (kind === "rivet" || config.driverKind === "rivet" || (config.driverKind === "hosted" && !kind)) return false;
    if (kind === "e2b" && !config.e2b) return false;
    const pinnedEgress = provider?.kind === "e2b" && provider.egress_image;
    return template.status === "active" && template.spec.network.mode === "restricted" && !pinnedEgress;
  });
  if (restricted && !config.egressImage) {
    throw new Error("POCKETCODER_EGRESS_IMAGE is required when an active template uses restricted networking");
  }
}

export function createWorkspaceDriver(
  config: ServerConfig,
  resolveRegistry?: RegistryResolver,
  sharedStorage?: KubernetesSharedStorage,
) {
  const egress = {
    ...(resolveRegistry ? { resolveRegistry } : {}),
    ...(config.egressImage ? { egressImage: config.egressImage } : {}),
    egressSigningKey: config.eventSigningKey,
  };
  const rivet = config.rivet && new RivetDriver({ ...config.rivet, inputTransfer: Boolean(config.inputStorage) });
  if (config.e2b) {
    const inputs = dockerInputProjectionOptions(config);
    if (!inputs) throw new Error("E2B workspace driver is missing its input projection settings.");
    const e2b = new E2bDriver({ ...config.e2b, ...egress, inputs });
    return rivet ? hostedWorkspaceDriver(e2b, rivet) : e2b;
  }
  if (rivet) return rivet;
  if (config.driverKind === "kubernetes") {
    if (config.inputStorage?.projection) throw new Error("Daemon-host input projection is supported by Docker only.");
    return new KubernetesDriver({
      ...(config.kubernetesSharedStorage
        ? { sharedStorage: sharedStorage ?? new KubernetesSharedStorage(config.kubernetesSharedStorage) }
        : {}),
      inputSource: kubernetesInputSource(config),
      ...egress,
      namespace: config.kubernetesNamespace,
      captureTerminationEvidence: true,
      lookupGceDeletion: gceDeletionLookup(process.env.POCKETCODER_GCE_DELETION_ZONE),
      gceDeletionReceiptsFile: process.env.POCKETCODER_GCE_DELETION_RECEIPTS_FILE,
      nodeSelector: config.kubernetesNodeSelector ?? undefined,
      tolerations: config.kubernetesTolerations,
      runtimeClassName: config.kubernetesRuntimeClass ?? undefined,
      ...(config.kubernetesServiceAccount ? { serviceAccountName: config.kubernetesServiceAccount } : {}),
    });
  }
  return new DockerDriver({
    ...(config.inputDir ? { inputDir: config.inputDir } : {}),
    inputProjection: dockerInputProjectionOptions(config),
    ...egress,
  });
}

export function createStorageDriver(config: ServerConfig) {
  if (config.storageBackend === "kubernetes-shared" && config.kubernetesSharedStorage)
    return new KubernetesSharedStorage(config.kubernetesSharedStorage);
  if (config.storageBackend === "filesystem") {
    return new FilesystemStorageDriver({
      workspaceRoot: config.workspaceDataDir as string,
      checkpointRoot: config.checkpointDir as string,
      ...(config.driverKind === "docker" ? { reclaim: dockerStorageReclaim() } : {}),
    });
  }
  return undefined;
}

export function createSecretResolver(config: ServerConfig) {
  if (config.secretProvider === "kubernetes") {
    return new KubernetesSecretResolver({ namespace: config.kubernetesNamespace });
  }
  if (config.secretProvider === "file") {
    return new FileSecretResolver({ root: config.secretRoot as string });
  }
  return undefined;
}

export async function reconcileStartup(
  store: Store,
  driver: WorkspaceDriver,
  storageDriver: ReturnType<typeof createStorageDriver>,
  log: ServerLog,
  metrics: RuntimeMetrics,
  reconcileCheckpointOperation?: (operation: WorkspaceOperationRow) => Promise<boolean>,
  discover?: () => Promise<DiscoveredProvider[] | undefined>,
): Promise<boolean> {
  try {
    await reconcileProviders({
      store,
      driver,
      ...(storageDriver ? { storageDriver } : {}),
      log,
      metrics,
      ...(discover ? { discover } : {}),
    });
    await reconcilePersistence({ store, driver, storageDriver, log, metrics, reconcileCheckpointOperation });
    return true;
  } catch (error) {
    log(`startup reconciliation failed: ${String(error)}`);
    return false;
  }
}

export function startExclusiveTimer(
  intervalMs: number,
  task: () => Promise<void>,
  errorContext: string,
  log: ServerLog,
): ReturnType<typeof setInterval> {
  let busy = false;
  return setInterval(() => {
    if (busy) return;
    busy = true;
    task()
      .catch((error) => log(`${errorContext}: ${String(error)}`))
      .finally(() => {
        busy = false;
      });
  }, intervalMs);
}

async function controllerResources(config: ServerConfig) {
  if (config.offNodeConfigFile && config.purgeConfigFile)
    throw new Error("Off-node accounts must use their existing purge identity, without a second purge config.");
  const offNode = config.offNodeConfigFile
    ? await loadOffNodeConfig(config.offNodeConfigFile, config.dataDir)
    : undefined;
  let accountPurge: AccountPurgeReader | undefined;
  if (offNode)
    accountPurge = createAccountPurgeReader({
      accountId: offNode.config.accountId,
      createRequestDigest: offNode.config.createRequestDigest,
      storage: offNode.config.storage,
    });
  else if (config.purgeConfigFile) accountPurge = await loadAccountPurgeReader(config.purgeConfigFile, config.dataDir);
  return { offNode, accountPurge };
}

export async function initializeController(
  config: ServerConfig,
  log: ServerLog,
  beforeOpen?: DatabaseOpenOptions["beforeOpen"],
) {
  const resources = await controllerResources(config);
  // Neither normal admission nor a fresh database may return after permanent intent.
  if ((await resources.accountPurge?.()) || (await loadPurgeState(config.dataDir)))
    throw new AccountPurgeRequiredError();
  return openConfiguredController(config, log, resources, beforeOpen);
}

export async function initializePurgingController(config: ServerConfig, log: ServerLog) {
  const resources = await controllerResources(config);
  if (!resources.accountPurge || !(await resources.accountPurge()))
    throw new Error("Private cleanup requires permanent purge authority.");
  if (await resources.accountPurge.completed()) throw new Error("Account purge is complete.");
  if (config.store.kind === "pglite" && !(await lstat(join(config.dataDir, "db"))).isDirectory())
    throw new Error("Private cleanup requires existing account data.");
  return openConfiguredController(config, log, resources);
}

async function openConfiguredController(
  config: ServerConfig,
  log: ServerLog,
  { offNode, accountPurge }: Awaited<ReturnType<typeof controllerResources>>,
  beforeOpen?: DatabaseOpenOptions["beforeOpen"],
) {
  if (config.pepper) {
    // With PostgreSQL the folder holds only controller state such as account and purge files.
    if (config.store.kind === "postgres") await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
    return {
      config,
      store: await initializeStore(config, log, offNode, beforeOpen),
      directory: await realpath(config.dataDir),
      offNode,
      accountPurge,
    };
  }
  const controller = await openControllerStore(config.dataDir, config.journalDir ?? undefined, {
    ...(offNode ? { acknowledgeJournal: offNode.journal.acknowledge } : {}),
    ...(beforeOpen ? { beforeOpen } : {}),
  });
  if (
    offNode &&
    Object.values(controller.keys).some((key) => Buffer.from(key, "base64url").equals(offNode.encryptionKey))
  ) {
    await controller.store.close();
    throw new Error("Off-node encryption key must differ from the controller key bundle.");
  }
  return {
    config: { ...config, ...controller.keys },
    store: controller.store,
    directory: controller.dataDirectory,
    // Only bundle keys are exact 32-byte files that a backup can carry unchanged.
    keyBundle: controller.keys,
    offNode,
    accountPurge,
  };
}

export async function reconcileCheckpointPreserves(
  store: Store,
  recover: (operation: WorkspaceOperationRow) => Promise<boolean>,
  transfers?: CheckpointTransferService,
  verifyComplete = false,
) {
  const pending = (await transfers?.reconcile(verifyComplete)) ?? 0;
  for (const operation of await store.listIncompleteOperations()) {
    if (operation.kind === "preserve" && operation.state === "running") await recover(operation);
  }
  return pending;
}

export function configuredIssuer(config: ServerConfig) {
  return createIssuerClient(config.issuerCaFile ? { ca: readFileSync(config.issuerCaFile, "utf8") } : {});
}

export function configuredGitRecipes({
  e2b,
  egressImage,
  rivet,
  templateGitRepositories,
}: ServerConfig): GitRecipeOptions | undefined {
  if (!templateGitRepositories) return undefined;
  return {
    repositories: templateGitRepositories,
    resolveE2b: e2b ? (manifest) => resolveE2bRecipeProvider(manifest, e2b, egressImage) : undefined,
    allowRivet: Boolean(rivet),
  };
}
