import { z } from "zod";

const at = z.iso.datetime({ offset: true });

// A purge is accepted once; retries return the same receipt. It completes only after every
// workspace the session ever used is purged and its saved files, attachments and history are gone.
export const PurgeReceiptSchema = z.strictObject({
  sessionId: z.uuid(),
  state: z.enum(["pending", "completed"]),
  acceptedAt: at,
  completedAt: at.nullable(),
  workspaces: z.array(z.strictObject({ workspaceId: z.uuid(), purgedAt: at.nullable() })),
});
export type PurgeReceipt = z.infer<typeof PurgeReceiptSchema>;
