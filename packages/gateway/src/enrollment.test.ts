import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { openDeviceSessions, sessionDigest } from "./device-sessions";
import { createEnrollment } from "./enrollment";
import { deviceLogin, parseSettings } from "./settings";
import { serveWorkspaceGateway } from "./workspace-gateway";

const issuer = "https://identity.example.com";
const clientId = "pocketcoder-gateway-test";
const subject = "account-holder-a";
const principalId = "748e265d-f81a-4894-b00f-3272434cae32";
const tenant = {
  subject,
  controller: "https://tenant-a.gateway.example.com",
  principalId,
  templates: ["my-codex"],
  issuerKey: "pkt_test-fixture-a",
};
const settings = parseSettings({
  issuer,
  clientId,
  tenants: [
    tenant,
    {
      ...tenant,
      subject: "account-holder-b",
      controller: "https://tenant-b.gateway.example.com",
      principalId: "0aa2d9c8-65e3-4f4e-a203-ecf3b39f89cd",
      templates: ["other-codex"],
      issuerKey: "pkt_test-fixture-b",
    },
  ],
});
const { publicKey, privateKey } = await generateKeyPair("RS256");
const jwks = createLocalJWKSet({ keys: [await exportJWK(publicKey)] });

function token(overrides: { sub?: string; aud?: string; iat?: number; email?: string; email_verified?: boolean } = {}) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    sub: subject,
    aud: clientId,
    iat: now,
    nonce: "0123456789abcdefghijklmno",
    ...overrides,
  })
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(issuer)
    .setExpirationTime(now + 600)
    .sign(privateKey);
}

const testEnrollment = (requestController: (url: string, init: RequestInit) => Promise<Response>, now = Date.now) =>
  createEnrollment(settings, { keys: jwks, sessions: openDeviceSessions(":memory:"), requestController, now });

const request = (credential: string, url = "https://gateway.example.com/v1/device-keys") =>
  new Request(url, { method: "POST", headers: { authorization: `Bearer ${credential}` } });

test("sign-in issues one expiring key through the enrolled account and template grant", async () => {
  const calls: { url: string; key: string | null; body: Record<string, unknown> }[] = [];
  const existing = new Set<string>();
  const enrollment = testEnrollment(async (url, options) => {
    const body = JSON.parse(String(options.body));
    const key = new Headers(options.headers).get("authorization");
    calls.push({ url: String(url), key, body });
    const replay = existing.has(body.request_id);
    existing.add(body.request_id);
    return Response.json({
      token: replay ? null : "pkt_device-fixture",
      key: { principal_id: principalId, expires_at: body.expires_at },
    });
  });
  const credential = await token();
  const response = await enrollment(request(credential, "https://gateway.example.com/v1/device-keys?tenant=tenant-b"));
  expect(response.status).toBe(201);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toMatchObject({
    endpoint: tenant.controller,
    token: "pkt_device-fixture",
  });
  expect(calls[0]).toMatchObject({
    url: `${tenant.controller}/v1/principals/${principalId}/keys`,
    key: `Bearer ${tenant.issuerKey}`,
    body: {
      templates: ["my-codex"],
      scopes: [
        "templates:read",
        "workspaces:create",
        "workspaces:read",
        "workspaces:cancel",
        "conversations:read",
        "logs:read",
      ],
    },
  });
  expect((await enrollment(request(credential))).status).toBe(409);
  expect(calls[1]).toEqual(calls[0]);
});

test("unknown subjects and invalid identity credentials stop before controller access", async () => {
  const enrollment = testEnrollment(async () => {
    throw new Error("Untrusted sign-in reached the controller");
  });
  expect((await enrollment(request(await token({ sub: "unenrolled" })))).status).toBe(403);
  expect((await enrollment(request(await token({ aud: "another-service" })))).status).toBe(401);
  expect((await enrollment(request(await token({ iat: 10 })))).status).toBe(401);
  expect((await enrollment(request("not-a-token"))).status).toBe(401);
});

test("a controller failure never returns upstream response content", async () => {
  const enrollment = testEnrollment(async () => new Response("private upstream body", { status: 403 }));
  const response = await enrollment(request(await token()));
  expect(response.status).toBe(502);
  expect(await response.text()).not.toContain("private upstream body");
});

test("settings reject wildcard template grants and multiple bindings for the same subject", () => {
  expect(() => parseSettings({ issuer, clientId, tenants: [{ ...tenant, templates: ["*"] }] })).toThrow();
  expect(() => parseSettings({ issuer, clientId, tenants: [tenant, tenant] })).toThrow();
});

test("a device renews its workspace key without another sign-in and can revoke its session", async () => {
  const keysIssued: string[] = [];
  let now = Date.now();
  let cachedKeyRevoked = false;
  const enrollment = testEnrollment(
    async (_url, options) => {
      if (options.method === "GET") return new Response(null, { status: cachedKeyRevoked ? 401 : 200 });
      const body = JSON.parse(String(options.body));
      keysIssued.push(body.request_id);
      return Response.json({
        token: `pkt_device-${keysIssued.length}`,
        key: { principal_id: principalId, expires_at: body.expires_at },
      });
    },
    () => now,
  );
  const signIn = await enrollment(request(await token()));
  const { sessionToken } = deviceLogin.parse(await signIn.json());
  expect(typeof sessionToken).toBe("string");
  const refresh = (url = "/v1/device-keys/refresh", method = "POST") =>
    enrollment(
      new Request(`https://gateway.example.com${url}`, {
        method,
        headers: { authorization: `Bearer ${sessionToken}` },
      }),
    );
  const renewed = await refresh();
  expect(renewed.status).toBe(200);
  expect(await renewed.json()).toMatchObject({ endpoint: tenant.controller, token: "pkt_device-1" });
  expect(keysIssued).toHaveLength(1);
  now += 60 * 60 * 1000;
  const [first, concurrent] = await Promise.all([refresh(), refresh()]);
  expect(first.status).toBe(200);
  expect(await first.json()).toMatchObject({ endpoint: tenant.controller, token: "pkt_device-2" });
  expect(await concurrent.json()).toMatchObject({ token: "pkt_device-2" });
  expect(keysIssued).toHaveLength(2);
  cachedKeyRevoked = true;
  expect(await (await refresh()).json()).toMatchObject({ token: "pkt_device-3" });
  expect(keysIssued).toHaveLength(3);
  expect((await refresh("/v1/device-session", "DELETE")).status).toBe(204);
  expect((await refresh()).status).toBe(401);
});

test("device sessions survive a restart and stop renewing after an account is removed", async () => {
  const directory = mkdtempSync(join(tmpdir(), "gateway-enrollment-"));
  const file = join(directory, "sessions.sqlite");
  let sessions = openDeviceSessions(file);
  const hits: string[] = [];
  const requestController = async (url: string, options: RequestInit) => {
    hits.push(url);
    const { expires_at } = JSON.parse(String(options.body));
    return Response.json({ token: "pkt_device-fixture", key: { principal_id: principalId, expires_at } });
  };
  try {
    const signIn = createEnrollment(settings, { keys: jwks, sessions, requestController });
    const enrolled = deviceLogin.parse(await (await signIn(request(await token()))).json());
    expect(sessions.active(sessionDigest(enrolled.sessionToken), Date.now())?.subject).toBe(subject);
    sessions.close();
    sessions = openDeviceSessions(file);
    const restart = createEnrollment(settings, { keys: jwks, sessions, requestController });
    const renew = request(enrolled.sessionToken, "https://gateway.example.com/v1/device-keys/refresh");
    expect((await restart(renew)).status).toBe(200);
    expect(hits).toHaveLength(2);
    const removed = createEnrollment({ ...settings, bindings: new Map() }, { keys: jwks, sessions, requestController });
    expect((await removed(renew)).status).toBe(401);
    expect((await restart(renew)).status).toBe(401);
    expect(hits).toHaveLength(2);
  } finally {
    sessions.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the PocketCoder Gateway connection renews and forwards scoped requests without disclosing keys", async () => {
  let now = Date.now();
  let issues = 0;
  let reflected = false;
  const calls: { url: string; method: string | undefined; auth: string | null; requestId: string | null }[] = [];
  const enrollment = testEnrollment(
    async (url, options) => {
      const headers = new Headers(options.headers);
      if (new URL(url).pathname.endsWith("/keys")) {
        const body = JSON.parse(String(options.body));
        return Response.json({
          token: `pkt_gateway-${++issues}`,
          key: { principal_id: principalId, expires_at: body.expires_at },
        });
      }
      calls.push({
        url,
        method: options.method,
        auth: headers.get("Authorization"),
        requestId: headers.get("Idempotency-Key"),
      });
      if (reflected) return Response.json({ secret: headers.get("Authorization") });
      if (new URL(url).pathname === "/v1/workspaces/activity") return new Response("Not Found", { status: 404 });
      return Response.json({ items: [], next_cursor: null }, { headers: { "Set-Cookie": "bad=1" } });
    },
    () => now,
  );
  const credentials = deviceLogin.parse(await (await enrollment(request(await token()))).json());
  const proxy = (path: string, method = "GET", credential = credentials.sessionToken) =>
    enrollment(
      new Request(`https://gateway.example.com${path}`, {
        method,
        headers: { Authorization: `Bearer ${credential}`, "Idempotency-Key": "local-request", "X-Tenant": "tenant-b" },
        ...(method === "POST" && { body: JSON.stringify({ external_id: "local-request" }) }),
      }),
    );

  expect((await proxy("/v1/templates?limit=5", "GET", credentials.token)).status).toBe(401);
  expect((await proxy("/v1/principals")).status).toBe(404);
  expect((await proxy("/v1/templates", "POST")).status).toBe(404);
  expect(calls).toHaveLength(0);
  const catalog = await proxy("/v1/templates?limit=5&cursor=next");
  expect(catalog.status).toBe(200);
  expect(catalog.headers.get("set-cookie")).toBeNull();
  expect(await catalog.json()).toEqual({ items: [], next_cursor: null });
  expect(calls.at(-1)).toMatchObject({
    url: `${tenant.controller}/v1/templates?limit=5&cursor=next`,
    auth: "Bearer pkt_gateway-1",
  });

  now += 60 * 60 * 1000;
  expect((await proxy("/v1/workspaces", "POST")).status).toBe(200);
  expect(calls.at(-1)).toEqual({
    url: `${tenant.controller}/v1/workspaces`,
    method: "POST",
    auth: "Bearer pkt_gateway-2",
    requestId: "local-request",
  });
  expect((await proxy("/v1/workspaces/activity?range=hour")).status).toBe(404);
  reflected = true;
  const denied = await proxy("/v1/templates");
  expect(denied.status).toBe(502);
  expect(await denied.text()).not.toContain("pkt_gateway-2");

  await proxy("/v1/device-session", "DELETE");
  expect((await proxy("/v1/workspaces")).status).toBe(401);
  expect(issues).toBe(2);
});

test("the HTTP gateway keeps a workspace request open through slow key renewal", async () => {
  let now = Date.now();
  let renewing = false;
  const enrollment = testEnrollment(
    async (url, options) => {
      if (new URL(url).pathname.endsWith("/keys")) {
        if (renewing) await Bun.sleep(6_500);
        const body = JSON.parse(String(options.body));
        return Response.json({
          token: "pkt_slow-key",
          key: { principal_id: principalId, expires_at: body.expires_at },
        });
      }
      await Bun.sleep(6_500);
      return Response.json({ items: [], next_cursor: null });
    },
    () => now,
  );
  const credentials = deviceLogin.parse(await (await enrollment(request(await token()))).json());
  now += 60 * 60 * 1000;
  renewing = true;
  const server = serveWorkspaceGateway(enrollment, { hostname: "127.0.0.1", port: 0 });
  try {
    const response = await fetch(new URL("/v1/templates", server.url), {
      headers: { authorization: `Bearer ${credentials.sessionToken}` },
      signal: AbortSignal.timeout(17_000),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ items: [], next_cursor: null });
  } finally {
    await server.stop(true);
  }
}, 20_000);
