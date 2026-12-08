import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHECKPOINT_ARCHIVE_FORMAT,
  type CheckpointArchiveRecord,
  type RecoveryUploadGrant,
  writeCheckpointArchive,
} from "@pstdio/pocketcoder-contracts";
import { createCheckpointCapture } from "@pstdio/pocketcoder-db/checkpoints";
import type { PrincipalRow, WorkspaceRow } from "@pstdio/pocketcoder-runtime-core";
import type { managedFixture } from "./managed-fixture.test";
import type { PlacementLauncher } from "./recovery";
import type { RecoveryArchives } from "./recovery-archives";

const MiB = 1024 * 1024;
// The archive a producer uploads: the session directory in PocketCoder's checkpoint format.
export async function upload(
  archives: RecoveryArchives,
  grant: RecoveryUploadGrant,
  files: Record<string, string>,
  mountName = "session",
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pc-recovery-root-")));
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "pc-recovery-scratch-")));
  for (const [name, content] of Object.entries(files)) await writeFile(join(root, name), content);
  const policy = { name: mountName, target: root, maxBytes: MiB, maxFiles: 100 };
  const capture = await createCheckpointCapture([{ root, policy }], {
    directory: scratch,
    maxIndexBytes: MiB,
    maxQueueBytes: MiB,
    check() {},
  });
  async function* records(): AsyncGenerator<CheckpointArchiveRecord> {
    for await (const entry of capture.entries()) {
      if (entry.kind === "file") yield { entry, payload: await capture.openPayload(entry) };
      else {
        await capture.validateEntry(entry);
        yield { entry };
      }
    }
  }
  const header = {
    format: CHECKPOINT_ARCHIVE_FORMAT as typeof CHECKPOINT_ARCHIVE_FORMAT,
    checkpoint_id: grant.pointId,
    workspace_id: grant.workspaceId,
    template_digest: grant.templateDigest,
    mounts: capture.mounts,
  };
  try {
    const body = writeCheckpointArchive(header, records(), { maxArchiveBytes: 4 * MiB });
    const request = new Request(grant.url, {
      method: "PUT",
      headers: { authorization: `Bearer ${grant.token}` },
      body,
    });
    return await archives.upload(request, grant.pointId);
  } finally {
    await capture.close();
    await rm(root, { recursive: true, force: true });
    await rm(scratch, { recursive: true, force: true });
  }
}

// Places a session's next generation on one replacement workspace, launched on first use, and
// stops compute the way the workspace service would.
export function replacementLauncher(m: Awaited<ReturnType<typeof managedFixture>>) {
  const launched: Awaited<ReturnType<typeof m.launch>>[] = [];
  const launcher: PlacementLauncher = {
    async create(_principal: PrincipalRow, _body, _key, workspaceId) {
      const next = launched[0] ?? (await m.launch(workspaceId));
      launched[0] = next;
      return (await m.f.store.getWorkspace(next.id)) as WorkspaceRow;
    },
    async stop(_principal, id) {
      await m.f.store.transition(id, { from: ["ready", "connected"], to: "terminating", at: new Date() });
      await m.f.store.transition(id, { from: ["terminating"], to: "canceled", at: new Date() });
      await m.f.store.managed.capacity.cleanup(id, 0, "provider_fenced", new Date());
      await m.f.store.managed.requests.completeCleanup(id);
    },
  };
  return { launched, launcher };
}
