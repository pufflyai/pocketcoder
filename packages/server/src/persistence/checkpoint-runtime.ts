import type {
  Store,
  WorkspaceDriver,
  WorkspaceStorageDriver,
  WorkspaceTransferRuntime,
} from "@pstdio/pocketcoder-runtime-core";
import type { Hub } from "../control-channel/hub";
import { createCheckpointTransferService } from "./checkpoint-transfer";
import { prepareDisposableRuntimeStorage, resolveDisposableStorageRef } from "./disposable-runtime-storage";

export type CheckpointTransferOptions = Omit<Parameters<typeof createCheckpointTransferService>[0], "store" | "hub">;

export function composeCheckpointRuntime(
  store: Store,
  hub: Hub,
  driver: WorkspaceDriver,
  storageDriver: WorkspaceStorageDriver | undefined,
  options: CheckpointTransferOptions | undefined,
) {
  if (!options) return {};
  if (driver.kind !== "docker" && driver.kind !== "kubernetes") {
    throw new Error("Checkpoint transfers require Docker or Kubernetes");
  }
  if (driver.kind === "docker" && storageDriver?.kind !== "filesystem") {
    throw new Error("Docker checkpoint transfers require configured filesystem persistence");
  }
  const checkpointTransfers = createCheckpointTransferService({ ...options, store, hub });
  const transferRuntime: WorkspaceTransferRuntime = {
    prepareStorage: (workspace) =>
      prepareDisposableRuntimeStorage(store, driver.kind, workspace, new Date(), storageDriver),
    cleanupWorkspace: async (workspace) => {
      await checkpointTransfers.cleanup(workspace.id);
      const storage = await store.getWorkspaceStorage(workspace.id);
      if (storage && storage.state !== "deleted") {
        const ref = storageDriver && (await resolveDisposableStorageRef(store, storageDriver, storage));
        if (ref) await storageDriver.deleteStorage(ref);
        const at = new Date();
        await store.updateWorkspaceStorage(storage.id, { state: "deleted", deletedAt: at, retainedUntil: null }, at);
      }
      // When Kubernetes has no provider receipt, a restart can still use the
      // expiry to prove there was no late submission.
      const needsAbsenceProof = driver.kind === "kubernetes" && workspace.launchAttempts > 0 && !workspace.providerRef;
      await store.updateWorkspace(
        workspace.id,
        { registrationDigest: null, reconnectDigest: null, ...(!needsAbsenceProof && { registrationExpiresAt: null }) },
        new Date(),
      );
      await driver.purgeInput(workspace.id);
    },
  };
  return { checkpointTransfers, transferRuntime };
}
