import { OpenAPIHono } from "@hono/zod-openapi";
import { ApiError } from "@pstdio/pocketcoder-contracts";
import {
  type AdmissionLimits,
  type ExecutionDispatcher,
  type MetricSink,
  type ResolvedWarmPool,
  RuntimeMetrics,
  Scheduler,
  type SchedulerDeps,
  type Store,
  WarmPoolManager,
  type WorkspaceDriver,
  type WorkspaceSecretResolver,
  type WorkspaceStorageDriver,
} from "@pstdio/pocketcoder-runtime-core";
import type { ServerWebSocket } from "bun";
import { createBunWebSocket } from "hono/bun";
import { registerAdministrationRoutes } from "./administration/administration-routes";
import { registerKeyExpiryRoutes } from "./administration/key-expiry-routes";
import { registerKeyRotationRoutes } from "./administration/key-rotation-routes";
import { registerKeyRoutes } from "./administration/keys-routes";
import { registerPrincipalRoutes } from "./administration/principals-routes";
import { registerOperatorRecoveryRoutes } from "./administration/recovery-routes";
import { InputStorage, type InputStorageOptions } from "./attachments/input-storage";
import { type ControlActivity, controlActivity } from "./control-channel/activity";
import { createAgentApp } from "./control-channel/agent-app";
import { Hub } from "./control-channel/hub";
import { PoolConnectionHub } from "./control-channel/pool-ws";
import { sessionCredentials } from "./control-channel/session-credentials";
import { controlStore } from "./control-channel/store";
import { registerConversationRoutes } from "./conversations/conversations-routes";
import { registerExecutionRoutes } from "./conversations/execution-routes";
import { LiveTurns } from "./conversations/live-turns";
import { composeDisplays } from "./displays/displays";
import { registerScreenshotRoutes } from "./displays/screenshot-routes";
import { createScreenshots, type ScreenshotOptions, type Screenshots } from "./displays/screenshots";
import { composeExecutionDispatcher } from "./execution-runtime";
import { journalGate } from "./http/journal-gate";
import { type AppEnv, errorHandler, machineAuth, requestId, requestLogging, requireScope } from "./http/middleware";
import { accountPurgeGate } from "./maintenance/account-purge";
import { type Maintenance, maintenanceGate } from "./maintenance/maintenance";
import { registerDiagnosticRoutes } from "./observability/diagnostics-routes";
import { Readiness } from "./observability/health";
import { createStructuredLogger, type StructuredLogger } from "./observability/observability";
import { registerArtifactRoutes } from "./persistence/artifact-routes";
import type { CheckpointTransferOptions, composeCheckpointRuntime } from "./persistence/checkpoint-runtime";
import { registerCheckpointRoutes } from "./persistence/checkpoints-routes";
import { registerExportRoutes } from "./persistence/export-routes";
import { finiteExportCleanup, finiteExports } from "./persistence/finite-exports";
import { type PersistenceLimits, PersistenceService } from "./persistence/persistence";
import { registerPurgeRoutes } from "./persistence/purge-routes";
import { registerRecoveryRoutes } from "./persistence/recovery-routes";
import { ViewAdmission } from "./previews/admission";
import { composePreviews } from "./previews/previews";
import { ViewPolicy } from "./previews/view-policy";
import { registerRelayRoutes } from "./relay/relay-routes";
import type { createIssuerClient } from "./secrets/issuer-client";
import type { createWorkspaceLeaseService } from "./secrets/lease-service";
import { registerSecretRoutes } from "./secrets/secret-routes";
import { controllerVault } from "./secrets/secret-vault";
import { composeSessionRecovery, type ManagedSessionDeps, registerManagedSessionRoutes } from "./sessions/compose";
import { type RecoveryArchives, recoveryArchives } from "./sessions/recovery-archives";
import { registerCatalogRoutes } from "./templates/catalog-routes";
import { terminalCallbacks } from "./terminals/terminal-audit";
import { terminalConnectValidator, terminalWsEvents } from "./terminals/terminal-ws";
import { composeWorkspaceRuntime, workspaceSecretFactory } from "./workspace-runtime";
import { registerLifetimeRoute } from "./workspaces/lifetime-route";
import { WorkspaceService } from "./workspaces/service";
import { registerWorkspaceRoutes } from "./workspaces/workspaces-routes";

export interface BuildDeps extends ManagedSessionDeps {
  assertAccountAllowed?: () => Promise<void>;
  inputStorageOptions?: InputStorageOptions;
  screenshotOptions?: ScreenshotOptions;
  publicViews?: import("./config/public-views").PublicViewConfig;
  authorizeLaunch?: SchedulerDeps["authorizeLaunch"];
  store: Store;
  driver: WorkspaceDriver & { cleanupInput?(workspaceId: string): Promise<void> };
  storageDriver?: WorkspaceStorageDriver;
  secretResolver?: WorkspaceSecretResolver;
  persistenceLimits?: PersistenceLimits;
  checkpointTransferOptions?: CheckpointTransferOptions;
  pepper: string;
  secretKey?: string;
  clusterLocalIssuers?: boolean;
  issuerClient?: ReturnType<typeof createIssuerClient>;
  eventSigningKey?: string;
  egressImage?: string | null;
  limits: AdmissionLimits;
  workloadLimits?: SchedulerDeps["workloadLimits"];
  workspaceServerUrl: string;
  // Where managed sessions' recovery archives are kept.
  recoveryDir?: string;
  instanceId?: string;
  logger?: StructuredLogger;
  metrics?: MetricSink;
  warmPools?: ResolvedWarmPool[];
  readiness?: Readiness;
  maintenance?: Maintenance;
}

export interface BuiltServer {
  sessionRecovery: ReturnType<typeof composeSessionRecovery>;
  executionDispatcher: ExecutionDispatcher;
  liveTurns: LiveTurns;
  inputs?: InputStorage;
  controlActivity: ControlActivity;
  screenshots?: Screenshots;
  app: OpenAPIHono<AppEnv>;
  agentApp: ReturnType<typeof createAgentApp>;
  websocket: ReturnType<typeof createBunWebSocket<ServerWebSocket>>["websocket"];
  hub: Hub;
  workspaceLeases?: ReturnType<typeof createWorkspaceLeaseService>;
  scheduler: Scheduler;
  service: WorkspaceService;
  persistence: PersistenceService;
  checkpointTransfers?: ReturnType<typeof composeCheckpointRuntime>["checkpointTransfers"];
  recovery?: RecoveryArchives;
  warmPool?: WarmPoolManager;
  metrics: MetricSink;
}

function registerHealthRoutes(app: OpenAPIHono<AppEnv>, deps: BuildDeps) {
  const readiness = deps.readiness ?? new Readiness();
  app.get("/livez", (c) =>
    c.json({
      ok: true,
      ...(deps.instanceId ? { instance_id: deps.instanceId } : {}),
    }),
  );
  app.get("/readyz", (c) => {
    const snapshot = readiness.snapshot();
    return c.json(
      {
        ...snapshot,
        ...(deps.instanceId ? { instance_id: deps.instanceId } : {}),
      },
      snapshot.ok ? 200 : 503,
    );
  });
}

function composeScreenshots(deps: BuildDeps, hub: Hub, service: WorkspaceService) {
  if (deps.screenshotOptions)
    return createScreenshots({ store: deps.store, hub, service, options: deps.screenshotOptions });
}

export function buildServer(input: BuildDeps): BuiltServer {
  return composeServer({ ...input, readiness: input.readiness ?? new Readiness() });
}

function composeServer(deps: BuildDeps & { readiness: Readiness }): BuiltServer {
  const { store, driver, pepper, limits } = deps;
  const logger = deps.logger ?? createStructuredLogger(() => {});
  const metrics = deps.metrics ?? new RuntimeMetrics();
  const log = (message: string) => logger.info("runtime.message", { message });
  const hub = new Hub(terminalCallbacks(store));
  const { workspaceLeases, workspaceIssuer, checkpointTransfers, transferRuntime } = composeWorkspaceRuntime(deps, hub);
  const poolHub = new PoolConnectionHub();
  const secretFactory = workspaceSecretFactory(pepper);
  const warmPool = deps.warmPools
    ? new WarmPoolManager({
        store,
        driver,
        connections: poolHub,
        secrets: secretFactory,
        workspaceServerUrl: deps.workspaceServerUrl,
        pools: deps.warmPools,
        onError: (context, error) => log(`${context}: ${String(error)}`),
      })
    : undefined;
  const persistenceHolder: { service?: PersistenceService } = {};
  const scheduler = new Scheduler({
    workloadLimits: deps.workloadLimits,
    admissionFenced: () => deps.maintenance?.fenced ?? false,
    ...(deps.authorizeLaunch ? { authorizeLaunch: deps.authorizeLaunch } : {}),
    store,
    driver,
    ...(deps.storageDriver ? { storageDriver: deps.storageDriver } : {}),
    ...(transferRuntime ? { transferRuntime } : {}),
    ...(deps.secretResolver ? { secretResolver: deps.secretResolver } : {}),
    revokeWorkspaceLeases: workspaceLeases?.revokeWorkspace,
    workspaceIssuer,
    completeOutputCleanup: finiteExportCleanup(store),
    finalizeOutputs: finiteExports({
      store,
      storageDriver: deps.storageDriver,
      readCapacity: deps.inputStorageOptions?.capacity,
    }),
    connections: hub,
    secrets: secretFactory,
    limits,
    workspaceServerUrl: deps.workspaceServerUrl,
    metrics,
    ...(warmPool ? { warmPool } : {}),
    preserveByPolicy: async (row, trigger) => persistenceHolder.service?.preserveByPolicy(row, trigger) ?? false,
    onError: (context, err) => log(`scheduler ${context}: ${String(err)}`),
  });
  const service = new WorkspaceService({
    store,
    scheduler,
    limits,
    deploymentDeadlineSeconds: deps.workloadLimits?.deadlineSeconds,
  });
  const screenshots = composeScreenshots(deps, hub, service);
  const inputs = composeInputs(deps);
  const readiness = deps.readiness;
  const producerStore = controlStore(store, deps.assertAccountAllowed);
  const liveTurns = new LiveTurns(producerStore);
  const recovery = deps.recoveryDir
    ? recoveryArchives({ store, directory: deps.recoveryDir, agentUrl: deps.workspaceServerUrl })
    : undefined;
  const executionDispatcher = composeExecutionDispatcher(deps, hub, inputs, log, liveTurns, recovery);
  const persistence = new PersistenceService({
    drainExecutions: (id) => executionDispatcher.drain(id),
    purgeInputs: async (id) => {
      // Persistence purge has fenced admission and proved provider termination.
      await store.inputs.finalizeForPurge(id, new Date());
      await (inputs?.purge(id) ?? assertNoStoredInputs(store, id));
    },
    store,
    revokeWorkspaceLeases: workspaceLeases?.revokeWorkspace,
    scheduler,
    driver,
    ...(deps.storageDriver ? { storageDriver: deps.storageDriver } : {}),
    ...(checkpointTransfers ? { checkpointTransfers } : {}),
    hub,
    workspaces: service,
    maxQueuedWorkspaces: limits.maxQueuedWorkspaces,
    log,
    ...(deps.persistenceLimits ? { limits: deps.persistenceLimits } : {}),
  });
  persistenceHolder.service = persistence;

  const { upgradeWebSocket, websocket } = createBunWebSocket<ServerWebSocket>();

  const app = new OpenAPIHono<AppEnv>({
    defaultHook: (result) => {
      if (!result.success) {
        const issue = result.error.issues[0];
        if (issue?.path.some((segment) => String(segment).toLowerCase() === "idempotency-key")) {
          throw new ApiError("validation.invalid", "Idempotency-Key header is required.");
        }
        throw new ApiError(
          "validation.invalid",
          issue ? `${issue.path.join(".") || "request"}: ${issue.message}` : "Invalid request.",
        );
      }
    },
  });
  app.onError(errorHandler(logger));
  const views = new ViewAdmission();
  const viewPolicy = new ViewPolicy(deps.publicViews);
  const previews = composePreviews({ store, service, hub, views, policy: viewPolicy });
  const displays = composeDisplays({ store, service, hub, views, policy: viewPolicy });
  app.use("*", accountPurgeGate(deps.assertAccountAllowed));
  app.use("*", displays.browser);
  app.use("*", previews.browser);
  app.use("*", requestId);
  app.use("*", requestLogging(logger));

  registerHealthRoutes(app, { ...deps, readiness });

  // Agent supervisor connection; authenticated by registration/reconnect
  // credentials, not machine keys, so it is registered before machineAuth.
  const activity = controlActivity(() => poolHub.fence());
  const wsDeps = {
    activity,
    executionDispatcher,
    assertAccountAllowed: deps.assertAccountAllowed,
    ...(workspaceLeases ? { workspaceLeases } : {}),
    store: producerStore,
    liveTurns,
    hub,
    scheduler,
    pepper,
    cleanupInput: driver.cleanupInput?.bind(driver),
    log,
    persistence,
    ...(checkpointTransfers ? { checkpointTransfers } : {}),
  };
  const agentApp = createAgentApp({
    assertAccountAllowed: deps.assertAccountAllowed,
    connection: wsDeps,
    screenshots,
    poolHub,
    ...(checkpointTransfers ? { checkpointTransfers } : {}),
    ...(recovery ? { recovery } : {}),
    warmPool,
    eventSigningKey: deps.eventSigningKey ?? pepper,
    logger,
    upgradeWebSocket,
  });
  app.all("/v1/agent/*", (c) => c.notFound());
  app.all("/v1/internal/*", (c) => c.notFound());

  // The generated OpenAPI document is served without machine auth so
  // tooling can consume the contract; it contains no secrets.
  app.doc("/v1/openapi.json", {
    openapi: "3.0.0",
    info: {
      title: "pocketcoder",
      version: "0.1.0",
      description: "MIT-licensed control plane for coding agents in isolated workspaces.",
    },
  });

  app.use("/v1/*", machineAuth(store, pepper));
  app.use("/v1/*", journalGate(store));
  if (deps.maintenance) app.use("/v1/*", maintenanceGate(deps.maintenance));

  const vault = controllerVault(store, deps);
  if (vault) registerSecretRoutes(app, vault);
  registerManagedSessionRoutes(app, { ...deps, store, executionDispatcher, inputs, previews, liveTurns });
  registerCatalogRoutes({ app, store, egressImage: deps.egressImage });
  registerPrincipalRoutes(app, store);
  registerKeyRoutes(app, store, pepper);
  registerKeyRotationRoutes(app, store, pepper);
  registerKeyExpiryRoutes(app, store);
  registerOperatorRecoveryRoutes(app, store, persistence);
  registerAdministrationRoutes({ app, store, persistence, warmPool });
  registerCheckpointRoutes({ app, store, service, persistence });
  registerRecoveryRoutes({ app, store, service, persistence });
  registerPurgeRoutes(app, persistence);
  registerArtifactRoutes({ app, store, service, persistence });
  registerConversationRoutes({ app, store, service, liveTurns, limits: deps.persistenceLimits });
  registerExecutionRoutes({ app, store, service, executionDispatcher });
  registerExportRoutes(app, store, service);
  registerLifetimeRoute(app, store, service);
  registerWorkspaceRoutes({ app, store, service });
  previews.register(app);
  displays.register(app);
  registerScreenshotRoutes(app, { store, service, screenshots });
  registerDiagnosticRoutes({ app, store, service });
  const terminalDeps = { store, hub, service };
  app.get(
    "/v1/workspaces/:id/terminal",
    requireScope("terminal:attach"),
    terminalConnectValidator(terminalDeps),
    upgradeWebSocket(terminalWsEvents(terminalDeps)),
  );

  registerRelayRoutes(app, { store, hub, service, inputs });
  return {
    sessionRecovery: composeSessionRecovery(store, service, log, sessionCredentials({ store, hub, workspaceLeases })),
    executionDispatcher,
    liveTurns,
    inputs,
    controlActivity: activity,
    app,
    screenshots,
    agentApp,
    websocket,
    hub,
    ...(workspaceLeases ? { workspaceLeases } : {}),
    scheduler,
    service,
    persistence,
    metrics,
    ...(checkpointTransfers ? { checkpointTransfers } : {}),
    ...(recovery ? { recovery } : {}),
    ...(warmPool ? { warmPool } : {}),
  };
}

async function assertNoStoredInputs(store: Store, workspaceId: string) {
  if ((await store.inputs.list()).some((row) => row.reference.workspaceId === workspaceId && row.state !== "expired"))
    throw new Error("Canonical input storage is unavailable for purge.");
}

function composeInputs(deps: BuildDeps) {
  if (deps.inputStorageOptions) return new InputStorage(deps.store.inputs, deps.inputStorageOptions);
}
