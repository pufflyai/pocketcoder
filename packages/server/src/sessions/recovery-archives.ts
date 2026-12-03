import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  type CheckpointArchiveHeader,
  type ExecutionRecord,
  RECOVERY_POINT_LIMITS,
  type RecoveryRestoreGrant,
  type RecoveryUploadGrant,
} from "@pstdio/pocketcoder-contracts";
import {
  createCheckpointArchivePublication,
  createVerifiedCheckpointArchive,
} from "@pstdio/pocketcoder-db/checkpoints";
import type { Store, WorkspaceRow } from "@pstdio/pocketcoder-runtime-core";

const GRANT_MS = 60 * 60_000;
const digest = (token: string) => `sha256:${createHash("sha256").update(token).digest("hex")}`;
const bearer = (request: Request) => request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";

function authorizeHeader(
  header: CheckpointArchiveHeader,
  point: { id: string; workspaceId: string; templateDigest: string },
) {
  if (
    header.checkpoint_id !== point.id ||
    header.workspace_id !== point.workspaceId ||
    header.template_digest !== point.templateDigest
  )
    throw new Error("Recovery archive does not belong to its recovery point.");
  for (const mount of header.mounts)
    if (mount.logical_bytes > RECOVERY_POINT_LIMITS.maxBytes || mount.file_count > RECOVERY_POINT_LIMITS.maxFiles)
      throw new Error("Recovery archive exceeds its limits.");
}

// Keeps managed sessions' recovery archives on the controller, next to its checkpoints, so any
// compute can restore them. Grants are bearer tokens scoped to one point and expire with it.
export function recoveryArchives(deps: { store: Store; directory: string; agentUrl: string; now?: () => Date }) {
  const folder = join(deps.directory, "recovery-points");
  const scratch = join(deps.directory, ".recovery-scratch");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  const points = deps.store.managed.recoveryPoints;
  const now = () => deps.now?.() ?? new Date();
  const url = (id: string) => `${deps.agentUrl.replace(/\/$/, "")}/v1/agent/recovery-points/${id}/archive`;

  return {
    // Capabilities sent with one managed request: an upload for this turn's point, and the
    // session's committed point when the request runs on other compute than the one that saved it.
    async grants(record: ExecutionRecord, workspace: WorkspaceRow) {
      const at = now();
      const expires = new Date(at.getTime() + GRANT_MS);
      const uploadToken = randomBytes(32).toString("base64url");
      const upload = await points.grant(record, workspace, digest(uploadToken), expires, at);
      if (!upload) return {};
      const recovery: RecoveryUploadGrant = {
        url: url(upload.id),
        token: uploadToken,
        pointId: upload.id,
        workspaceId: workspace.id,
        templateDigest: record.acceptance.templateDigest,
      };
      const identity = record.conversationIdentity;
      const latest = identity && (await points.latest(record.acceptance.callerPrincipalId, identity.conversation_id));
      if (!latest?.archiveDigest || latest.workspaceId === workspace.id) return { recovery };
      // A data folder restored from an older backup can lack the archive. The session then
      // continues from its full history instead of failing every turn.
      if (!latest.archiveName || !existsSync(join(folder, latest.archiveName))) return { recovery };
      const restoreToken = randomBytes(32).toString("base64url");
      await points.grantRestore(latest.id, digest(restoreToken), expires);
      const restore: RecoveryRestoreGrant = {
        url: url(latest.id),
        token: restoreToken,
        pointId: latest.id,
        workspaceId: latest.workspaceId,
        templateDigest: latest.templateDigest,
        archiveDigest: latest.archiveDigest,
      };
      return { recovery, restore, restoredTurnId: latest.turnId };
    },

    async upload(request: Request, id: string) {
      const point = await points.claimUpload(id, digest(bearer(request)), now());
      if (!point || !request.body) {
        await request.body?.cancel().catch(() => {});
        return new Response(null, { status: 401 });
      }
      const name = `${point.sessionId}-${id}.tar`;
      let verified: Awaited<ReturnType<typeof createVerifiedCheckpointArchive>> | undefined;
      let owner: ReturnType<typeof createCheckpointArchivePublication> | undefined;
      try {
        verified = await createVerifiedCheckpointArchive(request.body, {
          directory: scratch,
          maxArchiveBytes: RECOVERY_POINT_LIMITS.maxBytes,
          maxIndexBytes: RECOVERY_POINT_LIMITS.maxBytes,
          signal: request.signal,
          check() {},
          async authorizeHeader(header) {
            authorizeHeader(header, point);
          },
        });
        owner = createCheckpointArchivePublication(folder, name, () => {});
        await owner.write(verified);
        owner.publish();
        const { archiveDigest, archiveBytes } = verified.receipt;
        await points.uploaded(id, { name, digest: archiveDigest, bytes: archiveBytes });
        return Response.json({ archiveDigest });
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 422 });
      } finally {
        await owner?.close();
        await verified?.close();
      }
    },

    async download(request: Request, id: string) {
      const point = await points.claimRestore(id, digest(bearer(request)), now());
      if (!point?.archiveName) return new Response(null, { status: 401 });
      return new Response(Bun.file(join(folder, point.archiveName)).stream(), {
        headers: { "content-type": "application/x-tar" },
      });
    },

    // Deletes archives of retired points and of points that never committed.
    async sweep() {
      const swept = await points.sweep(now());
      for (const row of swept) if (row.archiveName) await rm(join(folder, row.archiveName), { force: true });
      await points.forget(swept.map((row) => row.id));
      return swept.length;
    },
  };
}
export type RecoveryArchives = ReturnType<typeof recoveryArchives>;
