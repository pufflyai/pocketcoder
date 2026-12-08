import { ExecutionDispatcher } from "@pstdio/pocketcoder-runtime-core";
import type { BuildDeps } from "./app";
import type { SessionTargets } from "./attach/session-targets";
import { createInputStorage, type InputStorage } from "./attachments/input-storage";
import { type RivetInputs, rivetInputs } from "./attachments/rivet-inputs";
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

export function composeInputs(deps: BuildDeps) {
  const { store, inputStorageOptions } = deps;
  const inputs = createInputStorage(store.inputs, inputStorageOptions);
  const inputTransfer =
    inputs && inputStorageOptions
      ? rivetInputs({
          store,
          inputs,
          agentUrl: deps.workspaceServerUrl,
          key: deps.pepper,
          transferMs: inputStorageOptions.limits.transferMs,
        })
      : undefined;
  return { inputs, inputTransfer };
}

export function composeExecutionDispatcher(
  deps: BuildDeps & { readiness: Readiness },
  hub: Hub,
  log: (message: string) => void,
  services: {
    inputs?: InputStorage;
    liveTurns: LiveTurns;
    recovery?: RecoveryArchives;
    targets?: SessionTargets;
    rivetInputs?: RivetInputs;
  },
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
      processTransport({ store, hub, driver, inputs: services.inputs }),
      conversationTransport({
        store,
        hub,
        driver,
        ...services,
        readCapacity: deps.inputStorageOptions?.capacity,
        sessionSeedBytes: deps.sessionSeedBytes,
      }),
    ),
    inspect: (workspace) => {
      const ref = { kind: workspace.providerKind ?? "", id: "", ...workspace.providerRef };
      return driver.inspectState?.(ref) ?? driver.inspect(ref);
    },
  });
}
