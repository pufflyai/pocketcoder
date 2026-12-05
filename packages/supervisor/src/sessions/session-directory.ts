import { existsSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { SessionRun } from "./producer";
import { installRecoveryPoint } from "./recovery-point";
import { SessionRunError } from "./run-error";

interface SessionDirectoryState {
  generation: number;
  pointId?: string;
}

export async function recordSessionDirectory(path: string, generation: number, pointId?: string) {
  const state: SessionDirectoryState = { generation, pointId };
  const staged = `${path}.tmp`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(staged, JSON.stringify(state), { mode: 0o600 });
  await rename(staged, path);
}

export async function prepareSessionDirectory(
  directory: string,
  statePath: string,
  run: Pick<SessionRun, "restore" | "priorMessages" | "restorePriorMessages" | "signal">,
) {
  const { restore, priorMessages, restorePriorMessages, signal } = run;
  if (!restore) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    return priorMessages;
  }
  const exists = existsSync(directory);
  if (exists) {
    const file = Bun.file(statePath);
    const local = (await file.exists()) ? ((await file.json()) as SessionDirectoryState) : undefined;
    if (local && local.generation >= restore.generation && (!local.pointId || local.generation > restore.generation))
      return priorMessages;
    if (local?.pointId === restore.pointId) return restorePriorMessages;
  }
  // The replacement is visible only after verification, so interrupted restores can retry.
  try {
    await installRecoveryPoint(directory, restore, signal, exists);
    await recordSessionDirectory(statePath, restore.generation, restore.pointId);
  } catch (error) {
    signal.throwIfAborted();
    throw new SessionRunError("restore_failed", `Could not restore the session's files: ${String(error)}`);
  }
  return restorePriorMessages;
}
