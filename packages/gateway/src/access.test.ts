import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ErrorEnvelopeSchema } from "@pstdio/pocketcoder-contracts";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { openDeviceSessions } from "./device-sessions";
import { createEnrollment } from "./enrollment";
import { findEnrollment, parseSettings } from "./settings";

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

const request = (credential: string, url = "https://gateway.example.com/v1/device-keys") =>
  new Request(url, { method: "POST", headers: { authorization: `Bearer ${credential}` } });

test("subject bindings cannot be selected by the email fallback", () => {
  const settings = parseSettings({
    issuer,
    clientId,
    tenants: [{ ...tenant, subject: "email:undefined" }],
  });
  expect(findEnrollment(settings, { subject: "unlisted-account" })).toBeUndefined();
  expect(findEnrollment(settings, { subject: "email:undefined" })?.binding.principalId).toBe(principalId);
});

test("an email enrollment requires verification and keeps controller authority behind the gateway", async () => {
  const email = "operator@example.com";
  const publicOrigin = "https://gateway.example.com";
  const enrollment = createEnrollment(
    parseSettings({
      issuer,
      clientId,
      publicOrigin,
      tenants: [{ ...tenant, subject: undefined, email }],
    }),
    {
      keys: jwks,
      sessions: openDeviceSessions(":memory:"),
      requestController: async () => {
        throw new Error("Browser enrollment exposed controller credentials");
      },
    },
  );
  expect((await enrollment(request(await token({ email, email_verified: false })))).status).toBe(403);
  expect(
    (await enrollment(request(await token({ email: "different@example.com", email_verified: true })))).status,
  ).toBe(403);
  const response = await enrollment(request(await token({ email, email_verified: true })));
  expect(response.status).toBe(201);
  expect(await response.json()).toEqual({ endpoint: publicOrigin, sessionToken: expect.stringMatching(/^pds_/) });
});

test("a machine uses its own expiring grant without a browser session", async () => {
  const machineToken = `pdm_${"m".repeat(43)}`;
  let now = Date.now();
  const calls: string[] = [];
  const enrollment = createEnrollment(
    parseSettings({
      publicOrigin: "https://gateway.example.com",
      tenants: [],
      machines: [
        {
          controller: tenant.controller,
          principalId,
          templates: tenant.templates,
          scopes: ["workspaces:read"],
          issuerKey: tenant.issuerKey,
          tokenDigest: createHash("sha256").update(machineToken).digest("hex"),
          expiresAt: new Date(now + 600_000).toISOString(),
        },
      ],
    }),
    {
      keys: jwks,
      sessions: openDeviceSessions(":memory:"),
      now: () => now,
      requestController: async (url, init) => {
        calls.push(url);
        if (init.method === "POST") {
          const body = JSON.parse(String(init.body));
          expect(Date.parse(body.expires_at)).toBeLessThanOrEqual(now + 600_000);
          return Response.json({
            token: "pkt_machine-fixture",
            key: { principal_id: principalId, expires_at: body.expires_at },
          });
        }
        expect(new Headers(init.headers).get("authorization")).toBe("Bearer pkt_machine-fixture");
        return Response.json({ data: [] });
      },
    },
  );
  const workspaces = (key: string) =>
    enrollment(
      new Request("https://gateway.example.com/v1/workspaces", {
        headers: { authorization: `Bearer ${key}` },
      }),
    );
  expect((await workspaces(machineToken)).status).toBe(200);
  expect((await workspaces(machineToken)).status).toBe(200);
  expect((await workspaces(`pdm_${"x".repeat(43)}`)).status).toBe(401);
  now += 600_001;
  expect((await workspaces(machineToken)).status).toBe(401);
  expect(calls).toEqual([
    `${tenant.controller}/v1/principals/${principalId}/keys`,
    `${tenant.controller}/v1/workspaces`,
    `${tenant.controller}/v1/workspaces`,
  ]);
});

test("machine and developer bindings cannot share a controller principal", () => {
  expect(() =>
    parseSettings({
      issuer,
      clientId,
      publicOrigin: "https://gateway.example.com",
      tenants: [tenant],
      machines: [
        {
          controller: "https://tenant-a-alias.gateway.example.com",
          principalId: principalId.toUpperCase(),
          templates: tenant.templates,
          issuerKey: tenant.issuerKey,
          tokenDigest: "a".repeat(64),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      ],
    }),
  ).toThrow("dedicated controller principal");
});

test("a missing or revoked workspace session tells the developer how to sign in again", async () => {
  const enrollment = createEnrollment(
    parseSettings({ issuer, clientId, publicOrigin: "https://gateway.example.com", tenants: [tenant] }),
    { sessions: openDeviceSessions(":memory:") },
  );
  const response = await enrollment(new Request("https://gateway.example.com/v1/workspaces"));
  expect(response.status).toBe(401);
  expect(ErrorEnvelopeSchema.parse(await response.json()).error).toMatchObject({
    code: "auth.invalid_key",
    message: expect.stringContaining("pcd auth logout, then pcd auth login"),
    details: { reason: "sign_in_again" },
  });
});

test("the gateway reloads a rotated controller issuer key without restarting", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gateway-key-"));
  const issuerKeyFile = join(directory, "issuer");
  const machineToken = `pdm_${"m".repeat(43)}`;
  let now = Date.now();
  const issuerCredentials: string[] = [];
  try {
    const enrollment = createEnrollment(
      parseSettings({
        publicOrigin: "https://gateway.example.com",
        tenants: [],
        machines: [
          {
            controller: tenant.controller,
            principalId,
            templates: tenant.templates,
            issuerKeyFile,
            tokenDigest: createHash("sha256").update(machineToken).digest("hex"),
            expiresAt: new Date(now + 7_200_000).toISOString(),
          },
        ],
      }),
      {
        sessions: openDeviceSessions(":memory:"),
        now: () => now,
        requestController: async (_url, init) => {
          if (init.method !== "POST") return Response.json({ items: [] });
          issuerCredentials.push(new Headers(init.headers).get("authorization") ?? "");
          const body = JSON.parse(String(init.body));
          return Response.json({
            token: "pkt_machine-fixture",
            key: { principal_id: principalId, expires_at: body.expires_at },
          });
        },
      },
    );
    const workspaces = () =>
      enrollment(
        new Request("https://gateway.example.com/v1/workspaces", {
          headers: { authorization: `Bearer ${machineToken}` },
        }),
      );
    expect((await workspaces()).status).toBe(502);
    await writeFile(issuerKeyFile, "pkt_first-issuer\n", { mode: 0o600 });
    expect((await workspaces()).status).toBe(200);
    await writeFile(issuerKeyFile, "pkt_second-issuer\n");
    now += 3_600_000;
    expect((await workspaces()).status).toBe(200);
    expect(issuerCredentials).toEqual(["Bearer pkt_first-issuer", "Bearer pkt_second-issuer"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
