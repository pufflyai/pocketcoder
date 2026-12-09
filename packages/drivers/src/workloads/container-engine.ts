import { ProviderNotSubmittedError, type WorkspaceLaunch } from "@pstdio/pocketcoder-runtime-core";

// A container engine needs privilege. Only the E2B driver keeps that privilege inside the job's
// own VM, so the other drivers refuse such a job before they create anything.
export function refuseContainerEngine({ workspace }: WorkspaceLaunch, driver: string) {
  if (workspace.templateSnapshot.manifest?.spec.containerEngine)
    throw new ProviderNotSubmittedError(
      new Error(`The ${driver} driver cannot give a job its own container engine. Use the E2B driver.`),
    );
}
