// The agent controller's side of an attachment: which workspace on another controller a managed
// session's tools work in. This controller keeps the lease and forwards the producer's tool calls
// with it. The producer only gets a grant that is good for its session's turn on its workspace.
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import {
  ApiError,
  type AttachOperation,
  AttachTargetSchema,
  ERROR_CODES,
  type ErrorCode,
  type ExecutionRecord,
  type SessionTarget,
  SessionTargetAttachSchema,
  type SessionTargetGrant,
} from "@pstdio/pocketcoder-contracts";
import type { SessionTargetRow, Store, WorkspaceRow } from "@pstdio/pocketcoder-runtime-core";

// Long enough for a turn's tool calls. The grant ends sooner when the session detaches or moves.
const GRANT_MS = 60 * 60_000;
const GRANT_DOMAIN = "pocketcoder-session-target-v1\0";
const CALL_MS = 11 * 60_000;

type Claims = {
  principalId: string;
  sessionId: string;
  workspaceId: string;
  leaseId: string;
  bindingId: string;
  exp: number;
};

export type SessionTargets = ReturnType<typeof sessionTargets>;

export function sessionTargets(deps: {
  store: Store;
  // Target controllers by name, as the operator configured them.
  controllers: Record<string, string>;
  signingKey: string;
  agentUrl: string;
  now?: () => Date;
}) {
  const now = () => deps.now?.() ?? new Date();
  const sign = (payload: string) =>
    createHmac("sha256", deps.signingKey).update(`${GRANT_DOMAIN}${payload}`).digest("base64url");

  function verify(token: string): Claims | null {
    const [payload, signature, extra] = token.split(".");
    if (!payload || !signature || extra) return null;
    const expected = Buffer.from(sign(payload));
    const actual = Buffer.from(signature);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString()) as Claims;
    return claims.exp > now().getTime() ? claims : null;
  }

  // Calls the target controller as the lease holder. Its error envelope passes through unchanged,
  // so the agent sees why a call failed and what to do next.
  async function call(
    target: Pick<SessionTargetRow, "controller" | "lease" | "sessionId">,
    operation: AttachOperation,
  ) {
    const url = deps.controllers[target.controller];
    if (!url) throw new ApiError("target.gone", `The target controller ${target.controller} is no longer configured.`);
    const response = await fetch(`${url}/v1/attach`, {
      method: "POST",
      headers: { authorization: `Bearer ${target.lease}`, "content-type": "application/json" },
      body: JSON.stringify({ session: target.sessionId, operation }),
      signal: AbortSignal.timeout(CALL_MS),
    }).catch((error: unknown) => {
      throw new ApiError("relay.upstream_error", `The target controller is unreachable: ${String(error)}`);
    });
    const body = (await response.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
    if (response.ok) return body;
    const code = body?.error?.code;
    if (code && code in ERROR_CODES) throw new ApiError(code as ErrorCode, body?.error?.message ?? code);
    throw new ApiError("relay.upstream_error", `The target controller answered ${response.status}.`);
  }

  // Detaching revokes the lease. A failure is harmless: the lease expires on its own soon.
  const release = (target: SessionTargetRow) => call(target, { op: "release" }).catch(() => {});

  function view(target: SessionTargetRow | null): { target: SessionTarget | null } {
    if (!target) return { target: null };
    return {
      target: {
        controller: target.controller,
        workspaceId: target.workspaceId,
        incarnationId: target.incarnationId,
        root: target.root,
        leaseId: target.leaseId,
        expiresAt: target.expiresAt.toISOString(),
        attachedAt: target.attachedAt.toISOString(),
      },
    };
  }

  return {
    // The caller has already read the session with its key, so the session is its own.
    async attach(principalId: string, sessionId: string, input: unknown) {
      const parsed = SessionTargetAttachSchema.safeParse(input);
      if (!parsed.success) throw new ApiError("validation.invalid", "Invalid session target.");
      const { controller, workspaceId, lease } = parsed.data;
      if (!deps.controllers[controller])
        throw new ApiError("validation.invalid", `Unknown target controller ${controller}.`, {
          controllers: Object.keys(deps.controllers),
        });
      // The target controller checks that the lease is live and was issued for this session.
      const described = AttachTargetSchema.parse(await call({ controller, lease, sessionId }, { op: "describe" }));
      if (described.workspaceId !== workspaceId)
        throw new ApiError("validation.invalid", "The lease belongs to another workspace.");
      const target = {
        bindingId: randomUUID(),
        principalId,
        sessionId,
        controller,
        workspaceId,
        incarnationId: described.incarnationId,
        root: described.root,
        leaseId: described.leaseId,
        lease,
        expiresAt: new Date(described.expiresAt),
        attachedAt: now(),
      };
      const previous = await deps.store.sessionTargets.put(target);
      if (previous && previous.leaseId !== target.leaseId) await release(previous);
      return view(target);
    },

    async get(principalId: string, sessionId: string) {
      return view(await deps.store.sessionTargets.get(principalId, sessionId));
    },

    async detach(principalId: string, sessionId: string) {
      const removed = await deps.store.sessionTargets.remove(principalId, sessionId);
      if (removed) await release(removed);
      return view(null);
    },

    // Sent with a managed request whose session is attached when the request is sent.
    async grant(record: ExecutionRecord, workspace: WorkspaceRow): Promise<SessionTargetGrant | undefined> {
      const sessionId = record.conversationIdentity?.conversation_id;
      const principalId = record.acceptance.callerPrincipalId;
      const target = sessionId && (await deps.store.sessionTargets.get(principalId, sessionId));
      if (!sessionId || !target) return undefined;
      const claims: Claims = {
        principalId,
        sessionId,
        workspaceId: workspace.id,
        leaseId: target.leaseId,
        bindingId: target.bindingId,
        exp: now().getTime() + GRANT_MS,
      };
      const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
      return {
        url: `${deps.agentUrl.replace(/\/$/, "")}/v1/agent/targets/${sessionId}`,
        token: `${payload}.${sign(payload)}`,
        root: target.root,
      };
    },

    // A producer's tool call. It must come from the workspace the session runs on now, so an old
    // generation of the session's compute cannot use the target after the session moved.
    async forward(token: string, sessionId: string, operation: AttachOperation) {
      const claims = verify(token);
      if (!claims || claims.sessionId !== sessionId)
        throw new ApiError("auth.invalid_key", "A valid session target grant is required.");
      const current = await deps.store.sessionTargets.current(claims.principalId, sessionId);
      if (!current)
        throw new ApiError("target.detached", "The session has no target workspace. Attach it to one first.");
      if (current.workspaceId !== claims.workspaceId)
        throw new ApiError("auth.invalid_key", "The session runs on other compute now.");
      // A replacement attachment needs its own grant even when it uses the same lease.
      if (current.target.bindingId !== claims.bindingId || current.target.leaseId !== claims.leaseId)
        throw new ApiError("auth.invalid_key", "The session attachment has changed.");
      return call(current.target, operation);
    },
  };
}
