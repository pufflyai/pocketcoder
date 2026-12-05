export interface AttachLeaseRow {
  id: string;
  workspaceId: string;
  incarnationId: string;
  principalId: string;
  keyId: string;
  session: string;
  root: string;
  secretDigest: Uint8Array;
  createdAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
}

export interface AttachLeaseStore {
  create(lease: AttachLeaseRow): Promise<AttachLeaseRow>;
  get(id: string): Promise<AttachLeaseRow | null>;
  revoke(id: string, now: Date): Promise<AttachLeaseRow | null>;
}

export interface SessionTargetRow {
  principalId: string;
  sessionId: string;
  controller: string;
  workspaceId: string;
  incarnationId: string;
  root: string;
  leaseId: string;
  lease: string;
  expiresAt: Date;
  attachedAt: Date;
}

export interface SessionTargetStore {
  // Replaces the session's earlier target and returns it, so its lease can be released.
  put(target: SessionTargetRow): Promise<SessionTargetRow | null>;
  get(principalId: string, sessionId: string): Promise<SessionTargetRow | null>;
  remove(principalId: string, sessionId: string): Promise<SessionTargetRow | null>;
}
