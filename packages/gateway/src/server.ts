import { createRemoteJWKSet } from "jose";
import { discovery } from "openid-client";
import { Pool } from "pg";
import { z } from "zod";
import { createAccountService } from "./account-service";
import { openDeviceSessions } from "./device-sessions";
import { createEnrollment } from "./enrollment";
import { openPostgresSessions } from "./postgres-sessions";
import { findEnrollment, parseSettings } from "./settings";
import { serveWorkspaceGateway, workspaceError } from "./workspace-gateway";

const configFile = process.env.POCKETCODER_GATEWAY_CONFIG;
if (!configFile) throw new Error("Set POCKETCODER_GATEWAY_CONFIG to the private enrollment configuration.");
process.umask(0o077);
const settings = parseSettings(await Bun.file(configFile).json());
if (!settings.publicOrigin) throw new Error("Set publicOrigin to the public HTTPS address of the gateway.");

const databaseUrl = process.env.POCKETCODER_GATEWAY_DATABASE_URL;
const sessionsPath = process.env.POCKETCODER_GATEWAY_SESSIONS;
const accountConfig = z
  .object({ secret: z.string().min(32), googleClientId: z.string().min(1), googleClientSecret: z.string().min(1) })
  .optional();
const accountVariables = {
  secret: process.env.BETTER_AUTH_SECRET,
  googleClientId: process.env.GOOGLE_CLIENT_ID,
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET,
};
const embedded = Object.values(accountVariables).some((value) => value !== undefined);
const env = accountConfig.safeParse(embedded ? accountVariables : undefined);
if (!env.success)
  throw new Error("Set BETTER_AUTH_SECRET and both Google web client settings for the account service.");
if (!databaseUrl && !sessionsPath)
  throw new Error("Configure a PostgreSQL connection or a private SQLite session path.");

async function externalIdentity(issuer: string, clientId: string) {
  const metadata = (await discovery(new URL(issuer), clientId)).serverMetadata();
  const jwksUrl = metadata.jwks_uri ? new URL(metadata.jwks_uri) : undefined;
  if (jwksUrl?.protocol !== "https:" || jwksUrl.username || jwksUrl.password || jwksUrl.hash) {
    throw new Error("The identity provider must publish an HTTPS JWKS URL.");
  }
  return { issuer: metadata.issuer, keys: createRemoteJWKSet(jwksUrl) };
}

const database = databaseUrl
  ? new Pool({ connectionString: databaseUrl, max: 10, connectionTimeoutMillis: 10_000 })
  : undefined;
database?.on("error", () => console.error("The gateway database connection was interrupted."));
if (env.data && (!database || settings.issuer !== settings.publicOrigin || !settings.clientId)) {
  throw new Error("The account service requires PostgreSQL, a native client ID and issuer equal to publicOrigin.");
}

async function startStore() {
  if (!database) return { sessions: openDeviceSessions(sessionsPath as string) };
  const lock = await database.connect();
  try {
    // Serialize bootstrap across gateway replicas before either accepts traffic.
    await lock.query("SELECT pg_advisory_lock(245901824)");
    const sessions = await openPostgresSessions(database);
    const account =
      env.data &&
      (await createAccountService({
        ...env.data,
        origin: settings.publicOrigin as string,
        clientId: settings.clientId as string,
        database,
        isEnrolled: (user) =>
          Boolean(
            findEnrollment(settings, {
              subject: user.id,
              email: user.emailVerified ? user.email.toLowerCase() : undefined,
            }),
          ),
      }));
    return { sessions, account };
  } finally {
    try {
      await lock.query("SELECT pg_advisory_unlock(245901824)");
    } finally {
      lock.release();
    }
  }
}

const { sessions, account } = await startStore();
const external =
  !account && settings.issuer && settings.clientId
    ? await externalIdentity(settings.issuer, settings.clientId)
    : undefined;
const enrollment = createEnrollment(
  { ...settings, issuer: external?.issuer ?? settings.issuer },
  {
    sessions,
    keys: account?.keys ?? external?.keys,
  },
);
const server = serveWorkspaceGateway(async (request) => {
  if (account) {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/api/auth/") || path.startsWith("/auth/") || path === "/.well-known/openid-configuration") {
      return account.fetch(request);
    }
  }
  try {
    return await enrollment(request);
  } catch {
    return workspaceError("relay.upstream_error", "The gateway session store could not complete the request.", {
      status: 503,
    });
  }
});
console.log(`PocketCoder Gateway enrollment listening on port ${server.port}`);
