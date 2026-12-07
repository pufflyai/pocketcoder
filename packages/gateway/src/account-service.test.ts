import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createAccountService } from "./account-service";

const origin = "https://workspaces.example.com";
const clientId = "workspace-cli";

async function accountService(database: Database) {
  return createAccountService({
    origin,
    clientId,
    database,
    secret: "test fixture with a long private signing secret",
    googleClientId: "test-google-client",
    googleClientSecret: "test-google-secret",
    isEnrolled: () => true,
  });
}

test("the account service publishes standard discovery and accepts a native PKCE client", async () => {
  using database = new Database(":memory:");
  const first = await accountService(database);
  const second = await accountService(database);
  const metadata = await first.fetch(new Request(`${origin}/.well-known/openid-configuration`));
  expect(metadata.status).toBe(200);
  const endpoints = (await metadata.json()) as { authorization_endpoint: string };
  expect(endpoints).toMatchObject({
    issuer: origin,
    authorization_endpoint: `${origin}/api/auth/oauth2/authorize`,
    token_endpoint: `${origin}/api/auth/oauth2/token`,
    token_endpoint_auth_methods_supported: ["none"],
  });
  expect(endpoints).not.toHaveProperty("userinfo_endpoint");
  expect(endpoints).not.toHaveProperty("end_session_endpoint");
  expect(endpoints).not.toHaveProperty("revocation_endpoint");
  expect(endpoints).not.toHaveProperty("introspection_endpoint");
  const url = new URL(endpoints.authorization_endpoint);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: "http://127.0.0.1:49152/callback",
    code_challenge_method: "S256",
    code_challenge: "a".repeat(43),
    nonce: "n".repeat(32),
    state: "s".repeat(32),
    scope: "openid email",
  }).toString();
  const authorize = await second.fetch(new Request(url.href, { headers: { Accept: "text/html" } }));
  expect(authorize.status).toBe(302);
  const signInPage = new URL(authorize.headers.get("location") as string, origin);
  expect(signInPage.pathname).toBe("/auth/login");
  const google = await second.fetch(
    new Request(`${origin}/api/auth/sign-in/social`, {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ provider: "google", callbackURL: "/auth/error", oauth_query: signInPage.search.slice(1) }),
    }),
  );
  expect(google.status).toBe(200);
  const googleUrl = new URL(((await google.json()) as { url: string }).url);
  expect(googleUrl.origin).toBe("https://accounts.google.com");
  expect(googleUrl.searchParams.get("redirect_uri")).toBe(`${origin}/api/auth/callback/google`);
  expect(google.headers.getSetCookie().length).toBeGreaterThan(0);
  url.searchParams.set("redirect_uri", "https://unregistered.example.com/callback");
  const rejected = await second.fetch(new Request(url.href, { headers: { Accept: "text/html" } }));
  expect(rejected.headers.get("location") ?? "").not.toContain("unregistered.example.com");
});
