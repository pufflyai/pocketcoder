import { randomUUID } from "node:crypto";
import type {
  PersistenceStore,
  RuntimeMountRef,
  StorageRef,
  WorkspaceRow,
  WorkspaceStorageDriver,
  WorkspaceStorageRow,
} from "@pstdio/pocketcoder-runtime-core";

export async function resolveDisposableStorageRef(
  store: PersistenceStore,
  driver: WorkspaceStorageDriver,
  allocation: WorkspaceStorageRow,
) {
  if (allocation.providerRef.kind === driver.kind) return allocation.providerRef as StorageRef;
  if (driver.kind !== "kubernetes-shared" || Object.keys(allocation.providerRef).length > 0) return;
  // The allocation owner is saved before the files are published. Recover the
  // physical reference if publication succeeded and saving its reply failed.
  const found = (await driver.listStorage()).find(({ storageId }) => storageId === allocation.id);
  if (!found) return;
  // An incomplete staging directory may have no manifest yet. Its recorded
  // allocation ID is sufficient because only the controller can write there.
  const incompleteStage = found.ref.staged === true && found.workspaceId === null;
  if (!incompleteStage && found.workspaceId !== allocation.workspaceId) {
    throw new Error("Shared allocation belongs to another workspace");
  }
  await store.updateWorkspaceStorage(allocation.id, { providerRef: found.ref }, new Date());
  return found.ref;
}

export async function prepareDisposableRuntimeStorage(
  store: PersistenceStore,
  providerKind: string,
  workspace: WorkspaceRow,
  at: Date,
  shared?: WorkspaceStorageDriver,
) {
  const disposableKind = providerKind === "kubernetes" ? "empty-dir" : "tmpfs";
  const finite = workspace.templateSnapshot.manifest?.spec.profile === "finite-process";
  if (finite && !shared?.readExports) throw new Error("Finite output extraction requires managed storage");
  const managed = shared?.kind === "kubernetes-shared" || finite;
  const kind = managed && shared ? shared.kind : disposableKind;
  const mounts = workspace.templateSnapshot.spec.persistence.mounts;
  if (mounts.length === 0) return [];
  let storage = await store.getWorkspaceStorage(workspace.id);
  if (!storage) {
    const id = randomUUID();
    storage = await store.insertWorkspaceStorage({
      id,
      workspaceId: workspace.id,
      principalId: workspace.principalId,
      providerKind,
      providerRef: managed ? {} : { kind, id },
      state: workspace.restoredFromCheckpointId ? "restoring" : "ready",
      mountManifest: mounts,
      logicalBytes: null,
      fileCount: null,
      retainedUntil: null,
      createdAt: at,
      updatedAt: at,
      deletedAt: null,
      lastErrorCode: null,
    });
  }
  if (managed && shared) {
    if (storage.state === "deleted") throw new Error("Shared runtime storage is unavailable");
    if (!Object.keys(storage.providerRef).length) {
      const { uid, gid } = workspace.templateSnapshot.spec.security;
      const allocated = await shared.allocate({
        storageId: storage.id,
        workspaceId: workspace.id,
        mounts,
        uid,
        gid,
        image: workspace.templateSnapshot.spec.image,
        retainForExtraction: finite,
      });
      await store.updateWorkspaceStorage(storage.id, { providerRef: allocated.ref, providerKind: shared.kind }, at);
      return allocated.mounts;
    }
    return shared.runtimeMounts(storage.providerRef as StorageRef, mounts);
  }
  if (storage.providerRef.kind !== kind || storage.state === "deleted") {
    throw new Error("Disposable runtime storage is unavailable");
  }
  const { uid, gid } = workspace.templateSnapshot.spec.security;
  return mounts.map(
    (mount): RuntimeMountRef => ({
      name: mount.name,
      target: mount.target,
      source:
        disposableKind === "empty-dir"
          ? { kind: disposableKind, maxBytes: mount.maxBytes }
          : { kind: disposableKind, maxBytes: mount.maxBytes, uid, gid },
    }),
  );
}
