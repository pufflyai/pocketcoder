import type { DiscoveredProvider, WorkspaceDriver, WorkspaceStorageDriver } from "../driver";
import type { MetricSink } from "../observability/metrics";
import type { Store, WorkspaceRow } from "../types";
import { recoverLegacyProviders } from "./legacy-providers";
import { measureReconciliation } from "./reconciliation-metrics";

// Server-restart recovery: reconcile database state with provider objects.
// Workspaces with a live provider wait for their supervisor to reconnect
// inside the disconnect grace; missing providers wait for proven cleanup before failure.

export interface ReconcileDeps {
  store: Store;
  driver: WorkspaceDriver;
  storageDriver?: WorkspaceStorageDriver;
  now?: () => Date;
  log?: (msg: string) => void;
  metrics?: MetricSink;
  discover?: () => Promise<DiscoveredProvider[] | undefined>;
}

export async function reconcileProviderRow(
  deps: Pick<ReconcileDeps, "store" | "storageDriver" | "log">,
  row: WorkspaceRow,
  found: Awaited<ReturnType<WorkspaceDriver["list"]>>[number] | undefined,
  now: Date,
): Promise<void> {
  // A missing provider does not prove its secrets and storage were cleaned up.
  // Let the scheduler finish termination, including after a partial removal.
  if (row.state === "queued" || row.state === "terminating") return;
  const mismatched = found && found.templateDigest !== row.templateDigest;
  if (mismatched) {
    deps.log?.(`reconcile: template digest mismatch for ${row.id}; failing workspace`);
  }
  const lost = !found || mismatched;
  if (lost && row.runtimeRegistration)
    await deps.store.endWorkspaceRuntime(row.id, row.runtimeRegistration.incarnationId, now);
  if (lost && ["connected", "ready", "pausing", "paused", "resuming"].includes(row.state)) {
    await deps.store.transition(row.id, {
      from: [row.state],
      to: "terminating",
      reason: "provider_lost",
      patch: { terminalIntent: "failed" },
      at: now,
    });
    return;
  }
  const connected = ["connected", "ready", "resuming"].includes(row.state);
  if (connected && !row.disconnectedAt) {
    // The old connection died with the previous server process; start the
    // reconnect grace now.
    await deps.store.updateWorkspace(row.id, { disconnectedAt: now }, now);
  }
}

function providerKey(workspaceId: string, kind: string) {
  return `${workspaceId}/${kind}`;
}

async function reconcileProviderState(deps: ReconcileDeps): Promise<void> {
  const now = deps.now ? deps.now() : new Date();
  await recoverLegacyProviders(deps, now);
  const rows = await deps.store.listNonterminal();
  const discovered = (await deps.discover?.()) ?? (await deps.driver.list());
  const byProvider = new Map(discovered.map((item) => [providerKey(item.workspaceId, item.ref.kind), item]));
  const byWorkspace = Map.groupBy(discovered, (item) => item.workspaceId);
  const known = new Set(rows.map((r) => r.id));

  for (const found of discovered) {
    if (!known.has(found.workspaceId)) {
      // Unknown objects are never adopted; they are quarantined for the
      // operator and logged loudly.
      deps.log?.(`reconcile: unknown provider object for workspace ${found.workspaceId}; leaving for inspection`);
    }
  }

  for (const row of rows) {
    const matches = byWorkspace.get(row.id);
    const discoveredOnce = matches?.length === 1 ? matches[0] : undefined;
    const found = row.providerKind ? byProvider.get(providerKey(row.id, row.providerKind)) : discoveredOnce;
    await reconcileProviderRow(deps, row, found, now);
  }
}

export async function reconcileProviders(deps: ReconcileDeps): Promise<void> {
  await measureReconciliation(deps.metrics, "provider", false, () => reconcileProviderState(deps));
}
