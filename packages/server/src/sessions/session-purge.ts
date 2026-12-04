import { isTerminal } from "@pstdio/pocketcoder-contracts";
import type { ManagedPurgeCandidate, PrincipalRow, Store } from "@pstdio/pocketcoder-runtime-core";
import type { PersistenceService } from "../persistence/persistence";

// Finishes accepted session purges. Each workspace the session used gets the ordinary workspace
// purge, which proves its provider stopped and removes its storage. A workspace other sessions
// still use is drained first, so they continue on new compute from their own saved files.
export function createSessionPurge(deps: {
  store: Store;
  persistence: Pick<PersistenceService, "purge">;
  // Removes the session's stored attachments; fails while any remain.
  purgeInputs?: (ownerId: string) => Promise<void>;
  now?: () => Date;
  log?: (message: string) => void;
}) {
  const { store } = deps;
  const now = () => deps.now?.() ?? new Date();

  // True once the workspace purge has succeeded.
  async function purgeWorkspace(
    principal: PrincipalRow,
    candidate: ManagedPurgeCandidate,
    { workspaceId, sharedWith }: ManagedPurgeCandidate["workspaces"][number],
  ) {
    const workspace = await store.getWorkspace(workspaceId);
    if (workspace && sharedWith > 0 && !isTerminal(workspace.state)) {
      await store.managed.capacity.drainForPurge(workspaceId, now());
      return false;
    }
    const key = `session-purge:${candidate.id.sessionId}:${workspaceId}`;
    return (await deps.persistence.purge(principal, workspaceId, key)).state === "succeeded";
  }

  async function advance(candidate: ManagedPurgeCandidate) {
    if (!candidate.closed) return;
    const principal = await store.getPrincipal(candidate.id.principalId);
    if (!principal) throw new Error("Purged session's principal is missing.");
    let remaining = 0;
    for (const workspace of candidate.workspaces) {
      if (workspace.purgedAt) continue;
      if (await purgeWorkspace(principal, candidate, workspace))
        await store.managed.purges.workspacePurged(candidate.id, workspace.workspaceId, now());
      else remaining++;
    }
    if (remaining) return;
    await deps.purgeInputs?.(candidate.inputOwnerId);
    await store.managed.purges.finish(candidate.id, now());
  }

  return {
    async tick() {
      // A restored controller must not act on a purge whose journal record could still be lost.
      await store.acknowledgeJournal?.();
      for (const candidate of await store.managed.purges.pending())
        await advance(candidate).catch((error) => deps.log?.(`session purge: ${String(error)}`));
    },
  };
}
