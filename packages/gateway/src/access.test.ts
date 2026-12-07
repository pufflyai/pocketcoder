import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { openDeviceSessions } from "./device-sessions";
import { createEnrollment } from "./enrollment";
import { parseSettings } from "./settings";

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
  const templates = (key: string) =>
    enrollment(
      new Request("https://gateway.example.com/v1/templates", {
        headers: { authorization: `Bearer ${key}` },
      }),
    );
  expect((await templates(machineToken)).status).toBe(200);
  expect((await templates(`pdm_${"x".repeat(43)}`)).status).toBe(401);
  now += 600_001;
  expect((await templates(machineToken)).status).toBe(401);
  expect(calls).toEqual([
    `${tenant.controller}/v1/principals/${principalId}/keys`,
    `${tenant.controller}/v1/templates`,
  ]);
});
