import { type JWTVerifyGetKey, jwtVerify } from "jose";
import type { EnrollmentSettings } from "./settings";

export async function verifyIdentity(credential: string, settings: EnrollmentSettings, keys?: JWTVerifyGetKey) {
  if (!keys || !settings.issuer || !settings.clientId) return undefined;
  const { payload } = await jwtVerify(credential, keys, {
    issuer: settings.issuer,
    audience: settings.clientId,
    algorithms: ["RS256", "EdDSA"],
    requiredClaims: ["sub", "iat", "exp", "nonce"],
    maxTokenAge: "5 minutes",
    clockTolerance: 5,
  });
  const audience = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (
    audience.length !== 1 ||
    (payload.azp !== undefined && payload.azp !== settings.clientId) ||
    typeof payload.nonce !== "string" ||
    !/^[A-Za-z0-9_-]{22,256}$/.test(payload.nonce) ||
    typeof payload.sub !== "string" ||
    !payload.sub ||
    typeof payload.iat !== "number" ||
    !Number.isSafeInteger(payload.iat)
  )
    return undefined;
  return {
    subject: payload.sub,
    email:
      payload.email_verified === true && typeof payload.email === "string" ? payload.email.toLowerCase() : undefined,
    nonce: payload.nonce,
    issuedAt: payload.iat,
  };
}
