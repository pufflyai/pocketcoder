import { createRemoteJWKSet } from "jose";
import { discovery } from "openid-client";
import { openDeviceSessions } from "./device-sessions";
import { createEnrollment } from "./enrollment";
import { parseSettings } from "./settings";
import { serveWorkspaceGateway } from "./workspace-gateway";

const configFile = process.env.POCKETCODER_GATEWAY_CONFIG;
if (!configFile) throw new Error("Set POCKETCODER_GATEWAY_CONFIG to the private enrollment configuration.");
const sessionsPath = process.env.POCKETCODER_GATEWAY_SESSIONS;
if (!sessionsPath) throw new Error("Set POCKETCODER_GATEWAY_SESSIONS to the private session database path.");
process.umask(0o077);
const settings = parseSettings(await Bun.file(configFile).json());
if (!settings.publicOrigin) throw new Error("Set publicOrigin to the public HTTPS address of the gateway.");

async function loadIdentityProvider(issuer: string, clientId: string) {
  const metadata = (await discovery(new URL(issuer), clientId)).serverMetadata();
  const jwksUrl = metadata.jwks_uri ? new URL(metadata.jwks_uri) : undefined;
  if (jwksUrl?.protocol !== "https:" || jwksUrl.username || jwksUrl.password || jwksUrl.hash) {
    throw new Error("The identity provider must publish an HTTPS JWKS URL.");
  }
  return { issuer: metadata.issuer, keys: createRemoteJWKSet(jwksUrl) };
}

const identity =
  settings.issuer && settings.clientId ? await loadIdentityProvider(settings.issuer, settings.clientId) : undefined;

const server = serveWorkspaceGateway(
  createEnrollment(
    { ...settings, issuer: identity?.issuer },
    {
      keys: identity?.keys,
      sessions: openDeviceSessions(sessionsPath),
    },
  ),
);
console.log(`PocketCoder Gateway enrollment listening on port ${server.port}`);
