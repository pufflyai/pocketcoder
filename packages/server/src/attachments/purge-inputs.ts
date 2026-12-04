import type { Store } from "@pstdio/pocketcoder-runtime-core";
import type { InputStorage } from "./input-storage";

// Removes one storage owner's stored inputs for a purge. Without configured input storage, purge
// can only succeed when nothing was ever stored for that owner.
export function storedInputPurge(store: Store, inputs: InputStorage | undefined) {
  return async (ownerId: string) => {
    if (inputs) return inputs.purge(ownerId);
    if ((await store.inputs.list()).some((row) => row.reference.workspaceId === ownerId && row.state !== "expired"))
      throw new Error("Canonical input storage is unavailable for purge.");
  };
}

// A workspace purge has fenced admission and proved provider termination before this runs.
export function workspaceInputPurge(store: Store, inputs: InputStorage | undefined) {
  const purge = storedInputPurge(store, inputs);
  return async (workspaceId: string) => {
    await store.inputs.finalizeForPurge(workspaceId, new Date());
    await purge(workspaceId);
  };
}
