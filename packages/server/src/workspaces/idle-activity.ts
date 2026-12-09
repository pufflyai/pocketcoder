import { parseDurationMs } from "@pstdio/pocketcoder-contracts";
import type { Store, WorkspaceRow } from "@pstdio/pocketcoder-runtime-core";

export function workspaceActivity(store: Pick<Store, "updateWorkspace">, workspace: WorkspaceRow) {
  const idleMs = parseDurationMs(workspace.templateSnapshot.spec.timeouts.idle);
  return {
    intervalMs: Math.max(1, Math.min(5_000, Math.floor(idleMs / 2))),
    record() {
      const at = new Date();
      return store.updateWorkspace(workspace.id, { lastActivityAt: at }, at);
    },
  };
}
