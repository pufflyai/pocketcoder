import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHECKPOINT_ARCHIVE_FORMAT,
  RECOVERY_POINT_LIMITS,
  type RecoveryRestoreGrant,
  type RecoveryUploadGrant,
} from "@pstdio/pocketcoder-contracts";
import { createFilesystemCheckpointDownload } from "../checkpoints/filesystem-download";
import { prepareFilesystemCheckpointUpload } from "../checkpoints/filesystem-upload";

// Bookkeeping memory for one archive's entry index, upload queue and install ledger.
const WORKING_BYTES = 64 * 1024 * 1024;
const policy = (target: string) => ({ name: "session", target, ...RECOVERY_POINT_LIMITS });

async function withScratch<T>(work: (scratch: string) => Promise<T>) {
  const scratch = await mkdtemp(join(tmpdir(), "pocketcoder-recovery-"));
  try {
    return await work(scratch);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

// Saves a session directory as the recovery point its grant names. Uses PocketCoder's verified
// archive format, so the controller checks every entry before it keeps the point.
export function saveRecoveryPoint(directory: string, grant: RecoveryUploadGrant, signal?: AbortSignal) {
  return withScratch(async (scratch) => {
    const header = {
      format: CHECKPOINT_ARCHIVE_FORMAT,
      checkpoint_id: grant.pointId,
      workspace_id: grant.workspaceId,
      template_digest: grant.templateDigest,
    } as const;
    const prepared = await prepareFilesystemCheckpointUpload(header, [{ root: directory, policy: policy(directory) }], {
      directory: scratch,
      maxIndexBytes: WORKING_BYTES,
      maxQueueBytes: WORKING_BYTES,
      maxArchiveBytes: RECOVERY_POINT_LIMITS.maxBytes,
      signal,
      check() {},
    });
    try {
      const response = await fetch(grant.url, {
        method: "PUT",
        headers: { authorization: `Bearer ${grant.token}`, "content-length": String(prepared.archiveBytes) },
        body: prepared.upload(),
        redirect: "error",
        signal,
      });
      if (!response.ok) throw new Error(`Recovery point upload failed with HTTP ${response.status}.`);
      const { archiveDigest } = (await response.json()) as { archiveDigest: string };
      return { id: grant.pointId, archiveDigest };
    } finally {
      await prepared.close();
    }
  });
}

// Installs a committed recovery point into a session directory that does not exist yet.
export function installRecoveryPoint(directory: string, grant: RecoveryRestoreGrant, signal?: AbortSignal) {
  return withScratch(async (scratch) => {
    const response = await fetch(grant.url, {
      headers: { authorization: `Bearer ${grant.token}` },
      redirect: "error",
      signal,
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error(`Recovery point download failed with HTTP ${response.status}.`);
    }
    // The installer only writes into a private directory owned by this process.
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const download = await createFilesystemCheckpointDownload(
      response.body,
      {
        source: {
          checkpointId: grant.pointId,
          workspaceId: grant.workspaceId,
          templateDigest: grant.templateDigest,
          archiveDigest: grant.archiveDigest,
        },
        destination: { workspaceId: grant.workspaceId, operationId: grant.pointId },
      },
      [{ parent: directory, policy: policy(directory) }],
      {
        directory: scratch,
        maxArchiveBytes: RECOVERY_POINT_LIMITS.maxBytes,
        maxIndexBytes: WORKING_BYTES,
        maxLedgerBytes: WORKING_BYTES,
        signal,
        check() {},
      },
    );
    try {
      await download.publish();
    } finally {
      await download.close();
    }
  });
}
