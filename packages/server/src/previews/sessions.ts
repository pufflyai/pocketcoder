import { createHash, createHmac, randomBytes } from "node:crypto";
import { ApiError, hasScope, type ViewSessionOptions } from "@pstdio/pocketcoder-contracts";
import { keyAuthority, type Store } from "@pstdio/pocketcoder-runtime-core";
import { templateAuthorized, type WorkspaceService } from "../workspaces/service";
import { previewIncarnation } from "./grants";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export interface PreviewSession {
  workspaceId: string;
  name: string;
  origin: string;
  keyId: string;
  expires: number;
  control?: boolean;
  mode: ViewSessionOptions["mode"];
  parentOrigin?: string;
  grantId?: string;
  incarnationId?: string;
}

export class PreviewSessions {
  private readonly tokens = new Map<string, PreviewSession>();
  private readonly sessions = new Map<string, PreviewSession>();
  private readonly embeds = new Map<string, PreviewSession>();
  private readonly frames = new Map<string, { session: PreviewSession; scope: string }>();
  private readonly frameRetryAt = new Map<string | undefined, number>();
  private readonly frameReclamations = new Map<string | undefined, Promise<void>>();
  private readonly streams = new Map<string, Set<() => void>>();

  track(session: PreviewSession, close: () => void) {
    const grantId = session.grantId;
    if (!grantId) return () => {};
    const streams = this.streams.get(grantId) ?? new Set<() => void>();
    streams.add(close);
    this.streams.set(grantId, streams);
    let tracked = true;
    return () => {
      if (!tracked) return;
      tracked = false;
      streams.delete(close);
      if (!streams.size && this.streams.get(grantId) === streams) this.streams.delete(grantId);
    };
  }
  pendingStreams(grantId: string) {
    return this.streams.get(grantId)?.size ?? 0;
  }
  closeGrant(grantId: string) {
    for (const entries of [this.tokens, this.sessions, this.embeds]) {
      for (const [id, session] of entries) if (session.grantId === grantId) entries.delete(id);
    }
    this.sweepFrames();
    for (const close of this.streams.get(grantId) ?? []) close();
  }

  constructor(
    private readonly store: Store,
    private readonly service: WorkspaceService,
    private readonly capacity = 4096,
  ) {}

  async mint(
    workspaceId: string,
    name: string,
    origin: string,
    keyId: string,
    control = false,
    options: ViewSessionOptions = { mode: "local" },
    grantId?: string,
  ) {
    this.sweep();
    if (this.full()) await this.reclaimInactiveGrants();
    if (this.full()) throw new ApiError("operation.conflict", "Preview session limit reached.");
    const hostedGrant = grantId && options.mode !== "local";
    const session: PreviewSession = {
      workspaceId,
      name,
      origin,
      keyId,
      control,
      ...options,
      ...(grantId ? { grantId: grantId.toLowerCase() } : {}),
      expires: hostedGrant ? Infinity : Date.now() + 60 * 60_000,
    };
    const { workspace, key } = await this.authorize(session);
    if (this.full()) throw new ApiError("operation.conflict", "Preview session limit reached.");
    session.expires = Math.min(session.expires, workspace.deadlineAt.getTime(), key.expiresAt?.getTime() ?? Infinity);
    session.incarnationId = previewIncarnation(workspace);
    const token = randomBytes(32).toString("base64url");
    // A grant already bounds access, so its one-use link can wait for a reviewer until that bound.
    const linkExpires = hostedGrant ? session.expires : Math.min(session.expires, Date.now() + 60_000);
    this.tokens.set(digest(token), { ...session, expires: linkExpires });
    return { token, expires: session.expires };
  }

  async exchange(token: string, origin: string) {
    const tokenId = digest(token);
    const session = this.tokens.get(tokenId);
    if (!session || session.expires <= Date.now() || session.origin !== origin)
      throw new ApiError("auth.invalid_key", "Invalid preview token.");
    // Consume before awaiting authority, so concurrent exchanges cannot replay it.
    this.tokens.delete(tokenId);
    const { workspace, key } = await this.authorize(session);
    session.expires = Math.min(
      session.grantId ? session.expires : Date.now() + 60 * 60_000,
      workspace.deadlineAt.getTime(),
      key.expiresAt?.getTime() ?? Infinity,
    );
    const secret = randomBytes(32).toString("base64url");
    this.sessions.set(digest(secret), session);
    let embedded: string | undefined;
    if (session.mode === "embedded") {
      embedded = randomBytes(16).toString("hex");
      // This reference can show the cookie fallback, but cannot authorize view content or streams.
      this.embeds.set(embedded, { ...session, expires: Math.min(session.expires, Date.now() + 60_000) });
    }
    return { secret, session, embedded };
  }

  async embedded(reference: string, origin: string) {
    const session = this.embeds.get(reference);
    if (!session || session.origin !== origin) throw new ApiError("auth.invalid_key", "Invalid embedded view.");
    await this.authorize(session);
    return session;
  }

  async lookup(secret: string, origin: string) {
    const session = this.sessions.get(digest(secret));
    if (!session || session.origin !== origin) throw new ApiError("auth.invalid_key", "Invalid preview session.");
    await this.authorize(session);
    return session;
  }

  async frameToken(session: PreviewSession, secret: string, scope: string) {
    // Repeated mounts reuse a path without keeping the browser's bearer token in memory.
    const token = createHmac("sha256", secret).update(`preview-frame:${scope}`).digest("base64url");
    const id = digest(token);
    if (this.frames.has(id)) return token;
    this.sweep();
    const limit = this.frameLimit(session);
    if (limit === "workspace") await this.reclaimFrames(session.workspaceId);
    if (limit === "controller") await this.reclaimFrames();
    if (this.sessions.get(digest(secret)) !== session) throw new ApiError("auth.invalid_key", "Preview session ended.");
    // Another mount may have issued this exact path during reclamation.
    if (this.frames.has(id)) return token;
    if (limit && this.frameLimit(session)) throw new ApiError("operation.conflict", "Preview frame limit reached.");
    this.frames.set(id, { session, scope });
    return token;
  }

  private frameLimit(session: PreviewSession) {
    let workspaceCount = 0;
    let sessionCount = 0;
    for (const frame of this.frames.values()) {
      if (frame.session.workspaceId === session.workspaceId) workspaceCount++;
      if (frame.session === session) sessionCount++;
    }
    if (sessionCount >= 128) return "session";
    if (workspaceCount >= Math.max(1, Math.floor(this.capacity / 8))) return "workspace";
    if (this.frames.size >= this.capacity) return "controller";
  }

  // A full workspace only needs to check grants holding its own frame slots.
  private reclaimFrames(workspaceId?: string) {
    const pending = this.frameReclamations.get(workspaceId);
    if (pending) return pending;
    // Cache only a refusal to scan again, never an authorization decision.
    const now = Date.now();
    for (const [id, until] of this.frameRetryAt) if (until <= now) this.frameRetryAt.delete(id);
    if (this.frameRetryAt.has(workspaceId)) return;
    const grants = new Set<string>();
    for (const { session } of this.frames.values()) {
      if (workspaceId && session.workspaceId !== workspaceId) continue;
      if (session.grantId) grants.add(session.grantId);
    }
    const reclaim = this.removeInactive(grants)
      .then((removed) => {
        if (!removed) this.frameRetryAt.set(workspaceId, Date.now() + 1000);
      })
      .finally(() => this.frameReclamations.delete(workspaceId));
    this.frameReclamations.set(workspaceId, reclaim);
    return reclaim;
  }

  private sweepFrames() {
    const active = new Set(this.sessions.values());
    for (const [id, frame] of this.frames) if (!active.has(frame.session)) this.frames.delete(id);
  }

  // Match the opaque path in memory. previewHttp authorizes every read after
  // workspace admission and before contacting the supervisor.
  resolveFrame(token: string, origin: string) {
    const frame = this.frames.get(digest(token));
    if (!frame || frame.session.origin !== origin || frame.session.expires <= Date.now())
      throw new ApiError("auth.invalid_key", "Invalid preview frame.");
    return frame;
  }

  async authorize(session: PreviewSession) {
    if (session.expires <= Date.now()) throw new ApiError("auth.invalid_key", "Preview session expired.");
    const found = await this.store.getMachineKeyWithPrincipal(session.keyId);
    if (!found) throw new ApiError("auth.invalid_key", "Preview key no longer exists.");
    const authority = keyAuthority(found.principal, found.key, new Date());
    const scope = session.name === "display" ? "display:view" : "previews:open";
    if (!hasScope(authority.scopes, scope)) throw new ApiError("auth.invalid_key", "Preview permission was removed.");
    if (session.control && !hasScope(authority.scopes, "display:control"))
      throw new ApiError("auth.missing_scope", "Display control permission was removed.");
    const principal = { ...found.principal, templateNames: authority.templateNames };
    const workspace = await this.service.getOwned(principal, session.workspaceId);
    if (session.incarnationId && session.incarnationId !== previewIncarnation(workspace))
      throw new ApiError("auth.invalid_key", "Preview incarnation has ended.");
    if (session.name !== "display" && session.mode !== "local" && !session.grantId)
      throw new ApiError("auth.invalid_key", "Cloud preview grant required.");
    await this.authorizeGrant(session, workspace);
    if (!templateAuthorized(principal, workspace.templateName))
      throw new ApiError("auth.invalid_key", "Template permission was removed.");
    if (workspace.state !== "ready" || workspace.purgeRequestedAt || workspace.deadlineAt.getTime() <= Date.now()) {
      throw new ApiError("workspace.not_ready", "Workspace preview is not active.");
    }
    const preview = workspace.templateSnapshot.spec.previews?.[session.name];
    if (session.name === "display") {
      if (!workspace.templateSnapshot.spec.display)
        throw new ApiError("validation.invalid", "Display is not declared by the workspace template.");
    } else if (!preview) throw new ApiError("validation.invalid", "Preview is not declared by the workspace template.");
    return { workspace, key: found.key, preview };
  }

  private async authorizeGrant(session: PreviewSession, workspace: Awaited<ReturnType<WorkspaceService["getOwned"]>>) {
    if (session.grantId) {
      const grant = await this.store.previewGrants.get(session.grantId);
      if (
        !grant ||
        grant.revokedAt ||
        grant.expiresAt.getTime() <= Date.now() ||
        grant.ceilingAt.getTime() <= Date.now() ||
        grant.workspaceId !== workspace.id ||
        grant.incarnationId !== previewIncarnation(workspace) ||
        grant.keyId !== session.keyId ||
        grant.principalId !== workspace.principalId ||
        !grant.previews.includes(session.name)
      )
        throw new ApiError("auth.invalid_key", "Preview grant is unavailable.");
      session.expires = Math.min(session.expires, grant.expiresAt.getTime());
    }
  }

  private full() {
    return this.tokens.size + this.sessions.size + this.embeds.size >= this.capacity;
  }

  // Another controller can revoke a grant or stop a workspace before the link expires.
  // Query only the grants present at capacity, leaving concurrent additions alone.
  private async reclaimInactiveGrants() {
    const candidates = new Set<string>();
    for (const entries of [this.tokens, this.sessions, this.embeds]) {
      for (const { grantId } of entries.values()) if (grantId) candidates.add(grantId);
    }
    await this.removeInactive(candidates);
  }

  private async removeInactive(candidates: Set<string>) {
    if (!candidates.size) return false;
    for (const id of await this.store.previewGrants.activeIds([...candidates], new Date())) candidates.delete(id);
    for (const entries of [this.tokens, this.sessions, this.embeds]) {
      for (const [id, session] of entries) if (session.grantId && candidates.has(session.grantId)) entries.delete(id);
    }
    this.sweepFrames();
    return candidates.size > 0;
  }

  private sweep() {
    for (const entries of [this.tokens, this.sessions, this.embeds]) {
      for (const [id, session] of entries) if (session.expires <= Date.now()) entries.delete(id);
    }
    this.sweepFrames();
  }
}
