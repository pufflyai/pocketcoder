import { oauthProvider, oauthProviderOpenIdConfigMetadata } from "@better-auth/oauth-provider";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { getMigrations } from "better-auth/db/migration";
import { jwt } from "better-auth/plugins";
import { createLocalJWKSet } from "jose";
import { z } from "zod";

const nativeRedirect = "http://127.0.0.1/callback";
const scopes = ["openid", "email"];
const authPaths = new Set([
  "GET /api/auth/oauth2/authorize",
  "GET /api/auth/jwks",
  "GET /api/auth/callback/google",
  "POST /api/auth/oauth2/token",
  "POST /api/auth/sign-in/social",
]);

const discoveryDocument = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  jwks_uri: z.string(),
  claims_supported: z.array(z.string()),
  scopes_supported: z.array(z.string()),
  grant_types_supported: z.array(z.string()),
  response_types_supported: z.array(z.string()),
  response_modes_supported: z.array(z.string()),
  token_endpoint_auth_methods_supported: z.array(z.string()),
  id_token_signing_alg_values_supported: z.array(z.string()),
  subject_types_supported: z.array(z.string()),
  code_challenge_methods_supported: z.array(z.string()),
  authorization_response_iss_parameter_supported: z.boolean(),
});

const loginPage = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>PocketCoder sign-in</title><main><h1>Sign in to PocketCoder</h1>
<button type="button" id="sign-in">Continue with Google</button><p role="status" id="status"></p></main>
<script src="/auth/google.js" defer></script></html>`;

const loginScript = `document.getElementById("sign-in").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const response = await fetch("/api/auth/sign-in/social", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ provider: "google", callbackURL: "/auth/error", errorCallbackURL: "/auth/error", oauth_query: location.search.slice(1) }),
    });
    if (!response.ok) throw new Error();
    const destination = new URL((await response.json()).url);
    if (destination.origin !== "https://accounts.google.com") throw new Error();
    location.assign(destination.href);
  } catch {
    document.getElementById("status").textContent = "Could not start Google sign-in. Try again from the CLI.";
    button.disabled = false;
  }
});`;

function browserResponse(body: string, type: string, status = 200) {
  return new Response(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": `${type}; charset=utf-8`,
      "Content-Security-Policy": "default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function createAccountService(input: {
  origin: string;
  clientId: string;
  database: NonNullable<BetterAuthOptions["database"]>;
  secret: string;
  googleClientId: string;
  googleClientSecret: string;
  isEnrolled: (user: { id: string; email: string; emailVerified: boolean }) => boolean;
}) {
  function requireEnrollment(user: Parameters<typeof input.isEnrolled>[0] | null) {
    if (!user || !input.isEnrolled(user)) throw new APIError("FORBIDDEN", { message: "Account is not enrolled." });
  }
  const auth = betterAuth({
    baseURL: input.origin,
    secret: input.secret,
    database: input.database,
    socialProviders: { google: { clientId: input.googleClientId, clientSecret: input.googleClientSecret } },
    account: { accountLinking: { enabled: false }, encryptOAuthTokens: true },
    logger: { disabled: true },
    databaseHooks: {
      user: { create: { before: async (user) => requireEnrollment(user) } },
      session: {
        create: {
          before: async (session, context) => {
            requireEnrollment((await context?.context.internalAdapter.findUserById(session.userId)) ?? null);
          },
        },
      },
    },
    disabledPaths: ["/token"],
    plugins: [
      jwt({
        disableSettingJwtHeader: true,
        jwt: { issuer: input.origin },
        jwks: { keyPairConfig: { alg: "RS256" } },
      }),
      oauthProvider({
        loginPage: "/auth/login",
        consentPage: "/auth/error",
        errorPage: "/auth/error",
        scopes,
        grantTypes: ["authorization_code"],
        requireOpenId: true,
        advertisedMetadata: { token_endpoint_auth_methods_supported: ["none"] },
        idTokenExpiresIn: 120,
        clientPrivileges: () => false,
        customIdTokenClaims: ({ user, scopes }) => {
          requireEnrollment(user);
          return scopes.includes("email") ? { email: user.email, email_verified: user.emailVerified } : {};
        },
      }),
    ],
  });
  const migrations = await getMigrations(auth.options);
  await migrations.runMigrations();
  const { adapter } = await auth.$context;
  const client = await adapter.findOne({ model: "oauthClient", where: [{ field: "clientId", value: input.clientId }] });
  if (!client) {
    await adapter.create({
      model: "oauthClient",
      data: {
        clientId: input.clientId,
        name: "PocketCoder CLI",
        type: "native",
        redirectUris: [nativeRedirect],
        scopes,
        grantTypes: ["authorization_code"],
        responseTypes: ["code"],
        tokenEndpointAuthMethod: "none",
        requirePKCE: true,
        skipConsent: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
  }
  const metadata = oauthProviderOpenIdConfigMetadata(auth);
  return {
    keys: async (...args: Parameters<ReturnType<typeof createLocalJWKSet>>) =>
      createLocalJWKSet(await auth.api.getJwks())(...args),
    async fetch(request: Request) {
      const { pathname } = new URL(request.url);
      if (request.method === "GET") {
        switch (pathname) {
          case "/.well-known/openid-configuration": {
            // Advertise the routes exposed by this service to the native client.
            const response = await metadata(request);
            if (!response.ok) return response;
            return Response.json(discoveryDocument.parse(await response.json()), {
              headers: { "Cache-Control": "no-store" },
            });
          }
          case "/auth/login":
            return browserResponse(loginPage, "text/html");
          case "/auth/google.js":
            return browserResponse(loginScript, "text/javascript");
          case "/auth/error":
            return browserResponse("Sign-in could not finish. Start a new sign-in from the CLI.", "text/plain", 400);
        }
      }
      if (authPaths.has(`${request.method} ${pathname}`)) return auth.handler(request);
      return new Response(null, { status: 404 });
    },
  };
}
