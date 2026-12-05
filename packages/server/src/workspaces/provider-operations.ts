import { ApiError, type ProviderOperation } from "@pstdio/pocketcoder-contracts";
import type { WorkspaceDriver } from "@pstdio/pocketcoder-runtime-core";

export type WorkspaceProvider = ReturnType<typeof workspaceProvider>;

// One controller runs one provider, so its missing operations hold for every template and session.
// The refusal comes before any state check: no retry or later state can make the operation work.
export function workspaceProvider(driver: Pick<WorkspaceDriver, "kind" | "unsupportedOperations">) {
  return {
    summary: () => ({ kind: driver.kind, unsupportedOperations: [...(driver.unsupportedOperations ?? [])] }),
    require(operation: ProviderOperation) {
      if (driver.unsupportedOperations?.includes(operation))
        throw new ApiError("operation.unsupported", `Workspaces on ${driver.kind} do not support ${operation}.`, {
          provider: driver.kind,
          operation,
        });
    },
  };
}
