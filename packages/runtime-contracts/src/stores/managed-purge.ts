import type { managed } from "@pstdio/pocketcoder-contracts";
import type { ManagedSessionIdentity } from "./managed-sessions";

// A session whose purge has not finished yet.
export interface ManagedPurgeCandidate {
  id: ManagedSessionIdentity;
  // Close has stopped the session's requests and the compute it owned alone.
  closed: boolean;
  // Every workspace the session ever used. `sharedWith` counts other sessions still placed there.
  workspaces: { workspaceId: string; sharedWith: number; purgedAt: string | null }[];
  // The storage owner of the session's attachments.
  inputOwnerId: string;
}
export interface ManagedPurgeStore {
  // Records a purge once for a closing session. Retries return the same receipt.
  accept(keyId: string, sessionId: string, at: Date): Promise<managed.PurgeReceipt>;
  pending(): Promise<ManagedPurgeCandidate[]>;
  workspacePurged(id: ManagedSessionIdentity, workspaceId: string, at: Date): Promise<void>;
  // Deletes the session's history, attachment records and generated files, then completes the
  // receipt. Returns false while saved files (recovery points) remain.
  finish(id: ManagedSessionIdentity, at: Date): Promise<boolean>;
}
