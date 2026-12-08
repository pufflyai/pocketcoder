// Saves and installs one conversation's folder of the agentOS VM as a controller recovery point.
// The VM keeps its files in memory, so they would die with the worker. The archive tools work on
// real folders, so the files pass through a private temporary folder on the worker that is deleted
// right after. Only files and folders are kept: the VM offers no way to read a symlink or a mode.
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import {
  RECOVERY_POINT_LIMITS,
  type RecoveryRestoreGrant,
  type RecoveryUploadGrant,
} from "@pstdio/pocketcoder-contracts";
import { installRecoveryPoint, saveRecoveryPoint } from "@pstdio/pocketcoder-supervisor/embedded";
import type { AgentOs } from "@rivet-dev/agentos-core";

type VmFiles = Pick<AgentOs["filesystem"], "readdirRecursive" | "readFiles" | "writeFiles" | "mkdir">;
// Files move between the VM and the worker in batches, so a large folder never sits in memory twice.
const BATCH = 64;

async function withCopy<T>(work: (copy: string) => Promise<T>) {
  const scratch = await mkdtemp(join(tmpdir(), "pocketcoder-session-"));
  try {
    return await work(join(await realpath(scratch), "session"));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export function saveSessionFolder(vm: VmFiles, folder: string, grant: RecoveryUploadGrant, signal?: AbortSignal) {
  return withCopy(async (copy) => {
    const entries = await vm.readdirRecursive(folder);
    const files = entries.filter((entry) => entry.type === "file");
    // Checked before copying, so an oversized folder never fills the worker's disk.
    const bytes = files.reduce((sum, entry) => sum + entry.size, 0);
    if (bytes > RECOVERY_POINT_LIMITS.maxBytes || entries.length > RECOVERY_POINT_LIMITS.maxFiles)
      throw new Error("The session folder exceeds the recovery point limits.");
    await mkdir(copy, { recursive: true, mode: 0o700 });
    for (const entry of entries)
      if (entry.type === "directory") await mkdir(join(copy, relative(folder, entry.path)), { recursive: true });
    const paths = files.map((entry) => entry.path);
    for (let start = 0; start < paths.length; start += BATCH)
      for (const file of await vm.readFiles(paths.slice(start, start + BATCH))) {
        if (!file.content) throw new Error(`Could not read ${file.path}: ${file.error}`);
        const target = join(copy, relative(folder, file.path));
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, file.content);
      }
    return saveRecoveryPoint(copy, grant, signal);
  });
}

export function installSessionFolder(vm: VmFiles, folder: string, grant: RecoveryRestoreGrant, signal?: AbortSignal) {
  return withCopy(async (copy) => {
    await installRecoveryPoint(copy, grant, signal);
    const entries = await readdir(copy, { recursive: true, withFileTypes: true });
    signal?.throwIfAborted();
    await vm.mkdir(folder, { recursive: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      signal?.throwIfAborted();
      await vm.mkdir(join(folder, relative(copy, join(entry.parentPath, entry.name))), { recursive: true });
    }
    const files = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
    for (let start = 0; start < files.length; start += BATCH) {
      signal?.throwIfAborted();
      const batch = files.slice(start, start + BATCH);
      const contents = await Promise.all(
        batch.map(async (path) => ({ path: join(folder, relative(copy, path)), content: await readFile(path) })),
      );
      signal?.throwIfAborted();
      const written = await vm.writeFiles(contents);
      const failed = written.find((result) => !result.success);
      if (failed) throw new Error(`Could not write ${failed.path}: ${failed.error}`);
    }
  });
}
