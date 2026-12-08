import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { JWTVerifyGetKey } from "jose";
import { z } from "zod";
import { type DeviceSessions, sessionDigest } from "./device-sessions";
import { verifyIdentity } from "./oidc";
import {
  type Connection,
  connection,
  controllerKey,
  type EnrollmentSettings,
  findEnrollment,
  type Grant,
} from "./settings";
import {
  forwardWorkspaceRequest,
  isWorkspaceRequest,
  workspaceJson as json,
  workspaceError,
} from "./workspace-gateway";

const keyResult = z.object({
  token: z.string().nullable(),
  key: z.object({ principal_id: z.uuid(), expires_at: z.iso.datetime() }),
});
const deviceLifetimeSeconds = 60 * 60;

type Binding = NonNullable<ReturnType<EnrollmentSettings["bindings"]["get"]>>;
type Issuance = { key: Connection } | { error: "sign_in_again" | "controller_unavailable"; status: 409 | 502 };
type Access = Issuance | { error: "sign_in_again" | "invalid_machine_token"; status: 401 };

function workspaceAccessError(error: Extract<Access, { error: string }>["error"]) {
  switch (error) {
    case "sign_in_again":
      return workspaceError("auth.invalid_key", "Run pcd auth logout, then pcd auth login to continue.", {
        details: { reason: "sign_in_again" },
      });
    case "invalid_machine_token":
      return workspaceError("auth.invalid_key", "The machine token is invalid or expired.");
    case "controller_unavailable":
      return workspaceError("relay.upstream_error", "The gateway could not obtain a controller key.");
  }
}

export function createEnrollment(
  settings: EnrollmentSettings,
  options: {
    keys?: JWTVerifyGetKey;
    sessions: DeviceSessions;
    requestController?: (url: string, init: RequestInit) => Promise<Response>;
    now?: () => number;
  },
) {
  const { keys, sessions, requestController = fetch, now = Date.now } = options;
  const cachedKeys = new Map<string, Connection>();
  const pending = new Map<string, Promise<Issuance>>();

  function bindingIdentity(binding: Binding) {
    return createHash("sha256")
      .update(
        JSON.stringify([
          settings.issuer,
          settings.clientId,
          binding.subject,
          binding.email,
          binding.controller,
          binding.principalId,
        ]),
      )
      .digest("hex");
  }

  async function issue(binding: Grant, requestId: string, issuedAt: number, expiry = Infinity): Promise<Issuance> {
    const expiresAt = new Date(Math.min((issuedAt + deviceLifetimeSeconds) * 1000, expiry)).toISOString();
    try {
      const issuerKey = binding.issuerKeyFile
        ? controllerKey.parse((await readFile(binding.issuerKeyFile, "utf8")).trim())
        : binding.issuerKey;
      const response = await requestController(`${binding.controller}/v1/principals/${binding.principalId}/keys`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${issuerKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          request_id: requestId,
          scopes: binding.scopes,
          templates: binding.templates,
          expires_at: expiresAt,
        }),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      if (response.status === 409) return { error: "sign_in_again", status: 409 };
      if (!response.ok) return { error: "controller_unavailable", status: 502 };
      const { key, token } = keyResult.parse(await response.json());
      if (key.principal_id !== binding.principalId || Date.parse(key.expires_at) !== Date.parse(expiresAt)) {
        return { error: "controller_unavailable", status: 502 };
      }
      if (!token) return { error: "sign_in_again", status: 409 };
      return { key: connection.parse({ endpoint: binding.controller, token, expiresAt }) };
    } catch {
      return { error: "controller_unavailable", status: 502 };
    }
  }

  function cache(digest: string, key: Connection) {
    cachedKeys.set(digest, key);
    setTimeout(
      () => {
        if (cachedKeys.get(digest) === key) cachedKeys.delete(digest);
      },
      Math.max(0, Date.parse(key.expiresAt) - now()),
    ).unref();
  }

  async function currentKey(digest: string, binding: Grant, expiry: number, probe: boolean): Promise<Issuance> {
    const cached = cachedKeys.get(digest);
    if (cached && Date.parse(cached.expiresAt) > now() + 60_000) {
      if (!probe) return { key: cached };
      try {
        const response = await requestController(`${binding.controller}/v1/templates?limit=1`, {
          method: "GET",
          headers: { Authorization: `Bearer ${cached.token}` },
          redirect: "error",
          signal: AbortSignal.timeout(4_000),
        });
        await response.body?.cancel();
        if (response.ok && Date.parse(cached.expiresAt) > now() + 60_000) return { key: cached };
        if (!response.ok && response.status !== 401) return { error: "controller_unavailable", status: 502 };
      } catch {
        return { error: "controller_unavailable", status: 502 };
      }
    }
    return issue(binding, randomUUID(), Math.floor(now() / 1000), expiry);
  }

  function getKey(digest: string, binding: Grant, expiry = Infinity, probe = false) {
    let renewal = pending.get(digest);
    if (!renewal) {
      renewal = currentKey(digest, binding, expiry, probe).finally(() => pending.delete(digest));
      pending.set(digest, renewal);
    }
    return renewal;
  }

  async function refresh(digest: string, probe = false): Promise<Access> {
    const session = await sessions.active(digest, now());
    if (!session) return { error: "sign_in_again", status: 401 };
    // Keep saved session keys readable during rollout. The fingerprint distinguishes overlapping keys.
    const binding = [settings.bindings.get(`subject:${session.subject}`), settings.bindings.get(session.subject)].find(
      (candidate) => candidate && bindingIdentity(candidate) === session.binding,
    );
    if (!binding) {
      await sessions.revoke(digest);
      cachedKeys.delete(digest);
      return { error: "sign_in_again", status: 401 };
    }

    const result = await getKey(digest, binding, Infinity, probe);
    if ("error" in result) return result;
    if (!(await sessions.extend(digest, now()))) return { error: "sign_in_again", status: 401 };
    if (cachedKeys.get(digest) !== result.key) cache(digest, result.key);
    return result;
  }

  async function forwardAuthorized(
    request: Request,
    digest: string,
    current: Connection,
    authorise: () => Promise<Access>,
  ) {
    const retry = request.clone();
    const response = await forwardWorkspaceRequest(request, current, requestController);
    if (response.status !== 401) {
      void retry.body?.cancel().catch(() => undefined);
      return response;
    }
    await response.body?.cancel();
    if (cachedKeys.get(digest) === current) cachedKeys.delete(digest);
    const fresh = await authorise();
    if ("error" in fresh) {
      void retry.body?.cancel().catch(() => undefined);
      return workspaceAccessError(fresh.error);
    }
    return forwardWorkspaceRequest(retry, fresh.key, requestController);
  }

  async function machineAccess(digest: string): Promise<Access> {
    const machine = settings.machineBindings.get(digest);
    const expiry = machine && Date.parse(machine.expiresAt);
    if (!machine || !expiry || expiry <= now()) return { error: "invalid_machine_token", status: 401 };
    const result = await getKey(digest, machine, expiry);
    if ("error" in result) return result;
    if (expiry <= now()) return { error: "invalid_machine_token", status: 401 };
    if (cachedKeys.get(digest) !== result.key) cache(digest, result.key);
    return result;
  }

  async function forwardMachine(request: Request, credential: string) {
    const digest = sessionDigest(credential);
    const access = await machineAccess(digest);
    if ("error" in access) return workspaceAccessError(access.error);
    return forwardAuthorized(request, digest, access.key, () => machineAccess(digest));
  }

  async function deviceRequest(
    request: Request,
    credential: string | undefined,
    action: "workspace" | "refresh" | "logout",
  ) {
    if (!credential || !/^pds_[A-Za-z0-9_-]{43}$/.test(credential)) {
      return action === "workspace" ? workspaceAccessError("sign_in_again") : json({ error: "sign_in_again" }, 401);
    }
    const digest = sessionDigest(credential);
    if (action === "logout") {
      await sessions.revoke(digest);
      cachedKeys.delete(digest);
      return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
    }
    const result = await refresh(digest, action === "refresh");
    if ("error" in result) {
      return action === "workspace" ? workspaceAccessError(result.error) : json({ error: result.error }, result.status);
    }
    if (action === "workspace") return forwardAuthorized(request, digest, result.key, () => refresh(digest));
    return json(result.key);
  }

  async function signIn(credential: string | undefined) {
    if (!credential || credential.length > 12_288) return json({ error: "invalid_identity" }, 401);
    let identity: Awaited<ReturnType<typeof verifyIdentity>>;
    try {
      identity = await verifyIdentity(credential, settings, keys);
    } catch (error) {
      if (error instanceof Error && error.name === "JWKSTimeout") return json({ error: "identity_unavailable" }, 503);
      return json({ error: "invalid_identity" }, 401);
    }
    return identity ? createSession(identity) : json({ error: "invalid_identity" }, 401);
  }

  async function createSession(identity: NonNullable<Awaited<ReturnType<typeof verifyIdentity>>>) {
    const enrolled = findEnrollment(settings, identity);
    if (!enrolled) return json({ error: "account_not_enrolled" }, 403);
    const { key: bindingKey, binding } = enrolled;

    const fingerprint = bindingIdentity(binding);
    const requestId = createHash("sha256")
      .update(JSON.stringify([settings.issuer, settings.clientId, identity.subject, identity.nonce]))
      .digest("hex");
    if (settings.publicOrigin) {
      const sessionToken = await sessions.create(requestId, bindingKey, fingerprint, now());
      if (!sessionToken) return json({ error: "sign_in_again" }, 409);
      return json({ endpoint: settings.publicOrigin, sessionToken }, 201);
    }
    const result = await issue(binding, requestId, identity.issuedAt);
    if ("error" in result) return json({ error: result.error }, result.status);
    const sessionToken = await sessions.create(requestId, bindingKey, fingerprint, now());
    if (!sessionToken) return json({ error: "sign_in_again" }, 409);
    cache(sessionDigest(sessionToken), result.key);
    return json({ ...result.key, sessionToken }, 201);
  }

  return async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    const credential = request.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9._-]+)$/i)?.[1];
    switch (`${request.method} ${pathname}`) {
      case "GET /healthz":
        return json({ status: "ok" });
      case "GET /v1/login-config":
        if (!settings.issuer || !settings.clientId) return json({ error: "sign_in_disabled" }, 404);
        return json({ issuer: settings.issuer, clientId: settings.clientId });
      case "POST /v1/device-keys":
        return signIn(credential);
      case "DELETE /v1/device-session":
        return deviceRequest(request, credential, "logout");
      case "POST /v1/device-keys/refresh":
        if (settings.publicOrigin) return json({ error: "not_found" }, 404);
        return deviceRequest(request, credential, "refresh");
    }
    if (!isWorkspaceRequest(request.method, pathname))
      return workspaceError("request.not_found", "Unknown gateway route.");
    if (credential && /^pdm_[A-Za-z0-9_-]{43}$/.test(credential)) return forwardMachine(request, credential);
    return deviceRequest(request, credential, "workspace");
  };
}
