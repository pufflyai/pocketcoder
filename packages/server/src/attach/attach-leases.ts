// Leases that let an agent session on another controller work in one of this controller's
// workspaces. A lease names the agent session, the workspace and its generation, and is checked
// again on every call, so stopping, replacing or purging the workspace ends it at once.
import { randomBytes, randomUUID } from "node:crypto";
import { posix } from "node:path";
import { digestSecret, verifySecret } from "@pstdio/pocketcoder-auth";
import {
  ApiError,
  ATTACH_LEASE_SECONDS,
  type AttachLease,
  AttachLeaseCreateSchema,
  type AttachTarget,
} from "@pstdio/pocketcoder-contracts";
import {
  type AttachLeaseRow,
  assertAuthorityScope,
  keyAuthority,
  type Store,
  type WorkspaceRow,
} from "@pstdio/pocketcoder-runtime-core";
import { previewIncarnation as generationOf } from "../previews/grants";

const TOKEN = /^pal_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_([A-Za-z0-9_-]+)$/;

// The checkout an attached agent works in: the mount the workspace's source was checked out into.
export function checkoutRoot(workspace: WorkspaceRow) {
  const { source, persistence } = workspace.templateSnapshot.spec;
  if (!source || !workspace.sourceDescriptor) return undefined;
  return persistence.mounts.find(({ name }) => name === source.destinationMount)?.target;
}

export function insideRoot(root: string, path: string) {
  const normalized = posix.normalize(path);
  return normalized === root || normalized.startsWith(root.endsWith("/") ? root : `${root}/`);
}

function serving(workspace: WorkspaceRow | null, lease: AttachLeaseRow) {
  return workspace?.state === "ready" && !workspace.purgeRequestedAt && generationOf(workspace) === lease.incarnationId;
}

export type AttachLeases = ReturnType<typeof attachLeases>;

export function attachLeases({
  store,
  pepper,
  now = () => new Date(),
}: {
  store: Store;
  pepper: string;
  now?: () => Date;
}) {
  function stateOf(lease: AttachLeaseRow, workspace: WorkspaceRow | null): AttachLease["state"] {
    if (lease.revokedAt) return "revoked";
    if (lease.expiresAt <= now()) return "expired";
    return serving(workspace, lease) ? "active" : "ended";
  }

  function view(lease: AttachLeaseRow, workspace: WorkspaceRow | null): AttachLease {
    return {
      id: lease.id,
      workspaceId: lease.workspaceId,
      incarnationId: lease.incarnationId,
      session: lease.session,
      root: lease.root,
      createdAt: lease.createdAt.toISOString(),
      expiresAt: lease.expiresAt.toISOString(),
      revokedAt: lease.revokedAt?.toISOString() ?? null,
      state: stateOf(lease, workspace),
    };
  }

  async function owned(workspace: WorkspaceRow, id: string) {
    const lease = await store.attachLeases.get(id);
    if (!lease || lease.workspaceId !== workspace.id || lease.principalId !== workspace.principalId)
      throw new ApiError("workspace.not_found", "Attach lease not found.");
    return lease;
  }

  return {
    view,

    async create(workspace: WorkspaceRow, keyId: string, input: unknown) {
      const parsed = AttachLeaseCreateSchema.safeParse(input);
      if (!parsed.success) throw new ApiError("validation.invalid", "Invalid attach lease request.");
      if (workspace.state !== "ready" || workspace.purgeRequestedAt)
        throw new ApiError("workspace.not_ready", "Only a ready workspace can be attached to.");
      const root = checkoutRoot(workspace);
      if (!root)
        throw new ApiError("operation.unsupported", "Only a workspace with a source checkout can be attached to.", {
          operation: "attach",
        });
      const at = now();
      const key = await store.getMachineKeyWithPrincipal(keyId);
      const seconds = parsed.data.ttlSeconds ?? ATTACH_LEASE_SECONDS.default;
      const expiresAt = new Date(
        Math.min(
          at.getTime() + seconds * 1000,
          workspace.deadlineAt.getTime(),
          key?.key.expiresAt?.getTime() ?? Infinity,
        ),
      );
      const id = randomUUID();
      const secret = randomBytes(32).toString("base64url");
      const lease = await store.attachLeases.create({
        id,
        workspaceId: workspace.id,
        incarnationId: generationOf(workspace),
        principalId: workspace.principalId,
        keyId,
        session: parsed.data.session,
        root,
        secretDigest: digestSecret(pepper, id, secret),
        createdAt: at,
        expiresAt,
        revokedAt: null,
      });
      return { ...view(lease, workspace), token: `pal_${id}_${secret}` };
    },

    async get(workspace: WorkspaceRow, id: string) {
      return view(await owned(workspace, id), workspace);
    },

    async revoke(workspace: WorkspaceRow, id: string) {
      const lease = await store.attachLeases.revoke((await owned(workspace, id)).id, now());
      if (!lease) throw new ApiError("workspace.not_found", "Attach lease not found.");
      return view(lease, workspace);
    },

    // The lease holder's check on every call. The issuing key must still hold the terminal
    // permission, because an attached agent can do what a terminal user can.
    async authorize(token: string, session: string) {
      const parsed = TOKEN.exec(token);
      const lease = parsed && (await store.attachLeases.get(parsed[1] as string));
      if (!parsed || !lease || !verifySecret(pepper, lease.id, parsed[2] as string, lease.secretDigest))
        throw new ApiError("auth.invalid_key", "A valid attach lease is required.");
      if (lease.session !== session) throw new ApiError("auth.invalid_key", "This lease belongs to another session.");
      const key = await store.getMachineKeyWithPrincipal(lease.keyId);
      if (lease.revokedAt || lease.expiresAt <= now() || !key)
        throw new ApiError(
          "target.lease_ended",
          "The attach lease expired or was revoked. Attach the session again with a new lease.",
        );
      assertAuthorityScope(keyAuthority(key.principal, key.key, now()), "terminal:attach");
      const workspace = await store.getWorkspace(lease.workspaceId);
      if (!workspace || !serving(workspace, lease))
        throw new ApiError(
          "target.gone",
          "The target workspace was stopped, replaced or purged. Attach to its replacement with a new lease.",
          { workspaceId: lease.workspaceId },
        );
      return { lease, workspace };
    },

    target(lease: AttachLeaseRow): AttachTarget {
      return {
        leaseId: lease.id,
        workspaceId: lease.workspaceId,
        incarnationId: lease.incarnationId,
        root: lease.root,
        expiresAt: lease.expiresAt.toISOString(),
      };
    },

    async release(lease: AttachLeaseRow) {
      await store.attachLeases.revoke(lease.id, now());
    },
  };
}
