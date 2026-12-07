import { expect, test } from "bun:test";
import { runStatus } from "./outcome";

const ran = (exitCode: number | null, signal: string | null = null) => ({
  phase: "exited",
  exitCode,
  signal,
});
const ended = { state: "succeeded", reason_code: null };

test("the job's own exit code decides pass or fail", () => {
  expect(runStatus({ phase: "terminal", cancel: null, outcome: ran(0) }, ended)).toBe("passed");
  expect(runStatus({ phase: "terminal", cancel: null, outcome: ran(3) }, ended)).toBe("failed");
});

test("the runner's own time limit reports a timeout, not a test failure", () => {
  expect(runStatus({ phase: "terminal", cancel: null, outcome: ran(124) }, ended)).toBe("timed_out");
});

test("a recorded deadline distinguishes a forced stop from the same command exit code", () => {
  const killed = { phase: "terminal", cancel: null, outcome: ran(137) };
  expect(runStatus(killed, ended, true)).toBe("timed_out");
  expect(runStatus(killed, ended, false)).toBe("failed");
  expect(runStatus({ ...killed, outcome: ran(124) }, ended, false)).toBe("failed");
});

test("a job stopped at the workspace deadline timed out", () => {
  const expired = { state: "expired", reason_code: "deadline_expired" };
  expect(runStatus({ phase: "terminal", cancel: null, outcome: ran(null, "SIGTERM") }, expired)).toBe("timed_out");
});

test("a canceled job is canceled, whatever it exited with", () => {
  const cancel = { cancelId: "c", requestedAt: "2026-12-05T00:00:00.000Z" };
  expect(runStatus({ phase: "canceled", cancel, outcome: ran(null, "SIGTERM") }, ended)).toBe("canceled");
  expect(runStatus({ phase: "terminal", cancel, outcome: ran(0) }, ended)).toBe("canceled");
});

test("a lost or unknown job never passes", () => {
  expect(runStatus({ phase: "lost", cancel: null, outcome: null }, ended)).toBe("error");
  expect(runStatus({ phase: "unknown", cancel: null, outcome: { phase: "lost" } }, ended)).toBe("error");
  expect(runStatus({ phase: "terminal", cancel: null, outcome: ran(null, "SIGKILL") }, ended)).toBe("error");
});
