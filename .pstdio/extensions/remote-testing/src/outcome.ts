type RunStatus = "passed" | "failed" | "timed_out" | "canceled" | "error";

// The exit code the template's runner uses when the run's own time limit stops the job.
export const TIMEOUT_EXIT_CODE = 124;

interface SettledExecution {
  phase: string;
  cancel: unknown;
  outcome: unknown;
}

// Only an observed exit of the job's own command can pass. A job that was lost, or stopped
// by a signal nobody asked for, reports an error instead of a guess.
export function runStatus(execution: SettledExecution, workspace: { state: string; reason_code: string | null }) {
  if (execution.cancel) return "canceled";
  const fact = execution.outcome as { phase?: string; exitCode?: number | null; signal?: string | null } | null;
  if (execution.phase !== "terminal" || fact?.phase !== "exited") return "error";
  if (fact.exitCode === 0) return "passed";
  if (fact.exitCode === TIMEOUT_EXIT_CODE) return "timed_out";
  if (typeof fact.exitCode === "number") return "failed";
  if (workspace.state === "expired" || workspace.reason_code === "deadline_expired") return "timed_out";
  return "error";
}
