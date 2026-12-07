import { ExecutionDispatcher } from "@pstdio/pocketcoder-runtime-core";
import type { BuildDeps } from "./app";
import type { SessionTargets } from "./attach/session-targets";
import type { InputStorage } from "./attachments/input-storage";
import type { Hub } from "./control-channel/hub";
import { processTransport } from "./control-channel/process-dispatch";
import { conversationTransport, executionTransport } from "./conversations/execution-transport";
import type { LiveTurns } from "./conversations/live-turns";
import type { Readiness } from "./observability/health";
import { type RecoveryArchives, recoveryArchives } from "./sessions/recovery-archives";

// Managed sessions' recovery archives live in the controller's data folder when it has one.
export function composeRecoveryArchives(deps: BuildDeps) {
  if (!deps.recoveryDir) return undefined;
  return recoveryArchives({ store: deps.store, directory: deps.recoveryDir, agentUrl: deps.workspaceServerUrl });
}

export function composeExecutionDispatcher(
  deps: BuildDeps & { readiness: Readiness },
  hub: Hub,
  inputs: InputStorage | undefined,
  log: (message: string) => void,
  liveTurns: LiveTurns,
  recovery?: RecoveryArchives,
  targets?: SessionTargets,
) {
  const { store, driver, limits, readiness } = deps;
  return new ExecutionDispatcher({
    store,
    sessionSeedBytes: deps.sessionSeedBytes,
    concurrency: Math.max(1, limits.globalActiveWorkspaces),
    canDispatch: () => !deps.maintenance?.active,
    onError: (error) => log(`execution dispatch failed: ${String(error)}`),
    onHealth: (failed) => readiness.set("execution-dispatch", failed ? "failed" : "ok"),
    transport: executionTransport(
      processTransport({ store, hub, driver, inputs }),
      conversationTransport({
        store,
        hub,
        driver,
        inputs,
        liveTurns,
        readCapacity: deps.inputStorageOptions?.capacity,
        sessionSeedBytes: deps.sessionSeedBytes,
        recovery,
        targets,
      }),
    ),
    inspect: (workspace) => {
      const ref = { kind: workspace.providerKind ?? "", id: "", ...workspace.providerRef };
      return driver.inspectState?.(ref) ?? driver.inspect(ref);
    },
  });
}
