import { z } from "zod";
import { WorkloadDigestSchema } from "../templates/workload-capabilities";

// Bounds for one session's saved files. A larger working tree completes its turn without a new
// recovery point, so the previous point stays authoritative.
export const RECOVERY_POINT_LIMITS = { maxBytes: 512 * 1024 * 1024, maxFiles: 100_000 } as const;

// One-use, expiring capability for one recovery point, sent with the request it belongs to.
export const RecoveryUploadGrantSchema = z.strictObject({
  url: z.url(),
  token: z.string().min(32).max(256),
  pointId: z.uuid(),
  workspaceId: z.uuid(),
  templateDigest: WorkloadDigestSchema,
});
export type RecoveryUploadGrant = z.infer<typeof RecoveryUploadGrantSchema>;

// Lets new compute read the session's committed point. The producer installs it only into a
// session directory that does not exist yet.
export const RecoveryRestoreGrantSchema = RecoveryUploadGrantSchema.extend({ archiveDigest: WorkloadDigestSchema });
export type RecoveryRestoreGrant = z.infer<typeof RecoveryRestoreGrantSchema>;
