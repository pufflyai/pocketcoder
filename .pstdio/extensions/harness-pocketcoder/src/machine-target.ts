import type { WorkspaceProviderRef } from "@pstdio/sdk/extensions";

export interface Machine {
  id: string;
  state:
    | "queued"
    | "provisioning"
    | "connected"
    | "ready"
    | "preserving"
    | "terminating"
    | "succeeded"
    | "failed"
    | "canceled"
    | "expired"
    | "preserved";
  agent_state: string;
  change_cursor: number;
  reason_code: string | null;
  failure: { log_tail: string } | null;
}

export const machinePath = (id: string) => `/v1/workspaces/${encodeURIComponent(id)}`;
export const isTerminal = (machine: Pick<Machine, "state">) =>
  ["succeeded", "failed", "canceled", "expired", "preserved"].includes(machine.state);
export const machineRef = (ref: WorkspaceProviderRef) => {
  if (ref.version !== 1 || typeof ref.data.instanceId !== "string" || typeof ref.data.machineId !== "string") {
    throw new Error("Invalid PocketCoder machine reference.");
  }
  return { instanceId: ref.data.instanceId, machineId: ref.data.machineId };
};
