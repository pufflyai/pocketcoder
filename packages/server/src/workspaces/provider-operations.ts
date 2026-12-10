import { ApiError, type ProviderOperation } from "@pstdio/pocketcoder-contracts";
import type { WorkspaceDriver } from "@pstdio/pocketcoder-runtime-core";
import { templateProviderKind } from "../lifecycle/hosted-workspace-driver";

export type WorkspaceProvider = ReturnType<typeof workspaceProvider>;

type Driver = Pick<WorkspaceDriver, "kind" | "unsupportedOperations" | "forTemplate" | "forProvider">;
type Template = Parameters<NonNullable<WorkspaceDriver["forTemplate"]>>[0];
type Workspace = { providerKind: string | null; templateSnapshot: Template };

function requireOperation(driver: Driver, operation: ProviderOperation) {
  if (driver.unsupportedOperations?.includes(operation))
    throw new ApiError("operation.unsupported", `Workspaces on ${driver.kind} do not support ${operation}.`, {
      provider: driver.kind,
      operation,
    });
}

export function workspaceProvider(driver: Driver) {
  function forTemplate(template: Template) {
    return driver.forTemplate?.(template) ?? driver;
  }

  return {
    routesByTemplate: Boolean(driver.forTemplate),
    summary(template: Template) {
      const selected = forTemplate(template);
      return { kind: selected.kind, unsupportedOperations: [...(selected.unsupportedOperations ?? [])] };
    },
    validate(template: Template) {
      const hosted = ["rivet", "e2b", "hosted"].includes(driver.kind);
      if (hosted && !template.manifest)
        throw new ApiError(
          "template.provider_unsupported",
          "apiVersion must be pocketcoder.dev/v1 for hosted templates.",
        );
      const required = templateProviderKind(template);
      if (driver.forTemplate && !required)
        throw new ApiError(
          "template.provider_unsupported",
          "kind must be agent or workload on a controller serving both runtimes.",
        );
      const realDriver = hosted || driver.kind === "docker" || driver.kind === "kubernetes";
      if (required && realDriver && forTemplate(template).kind !== required)
        throw new ApiError("template.provider_unsupported", `This template requires the ${required} runtime.`);
    },
    require(operation: ProviderOperation, workspace?: Workspace) {
      let selected = driver;
      if (workspace?.providerKind && driver.forProvider) selected = driver.forProvider(workspace.providerKind);
      else if (workspace) selected = forTemplate(workspace.templateSnapshot);
      requireOperation(selected, operation);
    },
  };
}
