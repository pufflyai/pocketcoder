import type { OutboxDispatcher, WarmPoolManager } from "@pstdio/pocketcoder-runtime-core";
import type { ServerConfig } from "../config/config";
import type { Maintenance } from "../maintenance/maintenance";
import { createCoordinatorTick } from "./coordinator-tick";
import type { ServerLog } from "./lifecycle";
import { startExclusiveTimer } from "./lifecycle-resources";
import type { loadPolicyReconciliation } from "./policy-reconciliation";
import { sharedStorageReadiness } from "./shared-storage-readiness";

// A workspace that ends during a turn never sends the turn's terminal fact.
async function closeEndedTurns({
  store,
  liveTurns,
}: Pick<Parameters<typeof startBackgroundTimers>[0], "store" | "liveTurns">) {
  for (const workspaceId of liveTurns.workspaces()) {
    const workspace = await store.getWorkspace(workspaceId);
    if (!workspace || workspace.terminalAt) await liveTurns.close(workspaceId, workspace?.terminalAt ?? new Date());
  }
}

// Every background tick pauses during a maintenance window and catches up after it.
export function startBackgroundTimers(
  deps: Parameters<typeof createCoordinatorTick>[0] & {
    config: ServerConfig;
    inputs?: import("../attachments/input-storage").InputStorage;
    liveTurns: import("../conversations/live-turns").LiveTurns;
    executionDispatcher: import("../app").BuiltServer["executionDispatcher"];
    sessionRecovery: { tick(): Promise<void> };
    sessionPurge: { tick(): Promise<void> };
    hub: { closeSilent(now: Date): string[] };
    recovery?: { sweep(): Promise<number> };
    maintenance: Maintenance;
    log: ServerLog;
    managedPrincipals?: () => Promise<void>;
    outbox: OutboxDispatcher;
    policyReconciliation: ReturnType<typeof loadPolicyReconciliation>;
    sharedStorageCheck?: () => Promise<void>;
    warmPool?: WarmPoolManager;
  },
) {
  const {
    config,
    maintenance,
    log,
    outbox,
    policyReconciliation,
    warmPool,
    readiness,
    persistence,
    executionDispatcher,
  } = deps;
  const start = (intervalMs: number, task: () => Promise<void>, errorContext: string) =>
    startExclusiveTimer(intervalMs, maintenance.pausable(task), errorContext, log);
  const timers = [
    start(config.schedulerIntervalMs, createCoordinatorTick(deps), "scheduler tick failed"),
    // Provider launches can wait for a pod to start while another workspace has a result to collect.
    start(config.schedulerIntervalMs, () => executionDispatcher.tick(), "execution dispatch tick failed"),
    start(config.outboxIntervalMs, () => outbox.tick(), "outbox tick failed"),
    start(config.schedulerIntervalMs, () => closeEndedTurns(deps), "conversation sweep failed"),
    start(config.schedulerIntervalMs, () => deps.sessionRecovery.tick(), "session placement failed"),
    start(config.schedulerIntervalMs, () => deps.sessionPurge.tick(), "session purge failed"),
    start(
      config.schedulerIntervalMs,
      async () => {
        for (const id of deps.hub.closeSilent(new Date())) log(`ws ${id}: closed after missed heartbeats`);
      },
      "silent connection sweep failed",
    ),
    start(
      60_000,
      async () => {
        await deps.inputs?.reconcile();
        await deps.store.binaryOutputs.prune(new Date());
        await deps.store.exports.prune(new Date());
        await deps.recovery?.sweep();
        if (config.sessionEventRetention) await deps.store.managed.history.prune(config.sessionEventRetention);
        const { deleted, skipped } = await persistence.pruneExpired();
        if (deleted > 0 || skipped > 0) log(`retention: deleted=${deleted} skipped=${skipped}`);
      },
      "retention sweep failed",
    ),
  ];
  if (policyReconciliation)
    timers.push(
      start(
        config.schedulerIntervalMs,
        async () => {
          try {
            await policyReconciliation.tick();
            readiness.set("policy-reconciliation", "ok");
          } catch (error) {
            readiness.set("policy-reconciliation", "failed");
            throw error;
          }
        },
        "policy reconciliation failed",
      ),
    );
  if (deps.sharedStorageCheck) {
    const check = sharedStorageReadiness(deps.sharedStorageCheck, readiness);
    // Check at startup rather than after the first interval, so readiness is not pending longer than needed.
    void check().catch((error) => log(`shared storage check failed: ${String(error)}`));
    timers.push(start(15_000, check, "shared storage check failed"));
  }
  // Renewal needs only minute precision: keys renew hours before they expire.
  if (deps.managedPrincipals)
    timers.push(start(300_000, deps.managedPrincipals, "managed principal reconciliation failed"));
  if (warmPool)
    timers.push(start(config.schedulerIntervalMs, () => warmPool.reconcile(), "warm pool reconciliation failed"));
  return {
    async stop() {
      for (const timer of timers) clearInterval(timer);
      await policyReconciliation?.drain();
      await executionDispatcher.stop();
    },
  };
}

// The parts of the built server that the background timers drive.
export function builtTimerDeps(built: import("../app").BuiltServer) {
  return {
    checkpointTransfers: built.checkpointTransfers,
    inputs: built.inputs,
    liveTurns: built.liveTurns,
    executionDispatcher: built.executionDispatcher,
    sessionRecovery: built.sessionRecovery,
    sessionPurge: built.sessionPurge,
    hub: built.hub,
    recovery: built.recovery,
  };
}
