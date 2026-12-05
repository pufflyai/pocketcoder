// A stand-in for a consumer's delegator and the API its CLI calls. It is the managed profile's
// issuer: the controller asks it for every credential slot of a chat. It mints its own short-lived
// CLI tokens, bound to the chat's owner, group, session and generation, and forwards the model slot
// to the model gateway's issuer. Revoking a generation ends that chat's tokens at the API at once.
// Only the controller can call the issuer; the workspace only ever holds the expiring tokens.
import { randomUUID } from "node:crypto";
import { localIssuerTls } from "./issuer-tls";
import type { startLeaseGateway } from "./lease-gateway";
import { IssuerMintSchema, IssuerRevokeSchema } from "./lease-gateway";

export const CLI_SLOT = "consumer-cli";
type Token = {
  credential: string;
  owner: string;
  group: string;
  sessionId: string;
  generation: number;
  expiresAt: number;
};
type ModelIssuer = Awaited<ReturnType<typeof startLeaseGateway>>;

export async function startCliDelegator(model: ModelIssuer, { ttlSeconds = 30 } = {}) {
  const { key, ca } = await localIssuerTls();
  const authorization = `Bearer ${randomUUID()}`;
  const policy = { resource: "consumer-api" };
  const tokens = new Map<string, Token>();
  const revoked = new Map<string, number>();
  const calls: { credential: string; status: number }[] = [];
  // The model slot stays with the model gateway, which alone holds the upstream key.
  const forward = (body: object) =>
    fetch(model.config.url, {
      method: "POST",
      headers: { authorization: model.config.authorization, "content-type": "application/json" },
      body: JSON.stringify(body),
      tls: { ca: model.ca },
    });

  const issuer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { key, cert: ca },
    async fetch(request) {
      if (request.method !== "POST" || request.headers.get("authorization") !== authorization)
        return new Response(null, { status: 401 });
      const body = (await request.json()) as Record<string, unknown>;
      if (body.operation === "revoke") {
        const input = IssuerRevokeSchema.safeParse(body);
        if (!input.success) return new Response(null, { status: 400 });
        const { session_id, generation } = input.data;
        revoked.set(session_id, Math.max(revoked.get(session_id) ?? 0, generation));
        const reply = await forward(body);
        return new Response(null, { status: reply.status });
      }
      const mint = IssuerMintSchema.safeParse(body);
      if (!mint.success || body.operation !== "mint") return new Response(null, { status: 400 });
      if (mint.data.slot !== CLI_SLOT) return forward({ ...body, policy: model.config.policy });
      const expiresAt = Math.min(Date.parse(mint.data.expires_at), Date.now() + ttlSeconds * 1000);
      const token: Token = {
        credential: `cli_${randomUUID()}`,
        owner: mint.data.owner,
        group: mint.data.group,
        sessionId: mint.data.session_id,
        generation: mint.data.generation,
        expiresAt,
      };
      tokens.set(token.credential, token);
      return Response.json({ credential: token.credential, expires_at: new Date(expiresAt).toISOString() });
    },
  });

  // The API refuses expired tokens and every token of a revoked generation.
  const valid = (credential: string) => {
    const token = tokens.get(credential);
    if (!token || token.expiresAt <= Date.now()) return null;
    return token.generation > (revoked.get(token.sessionId) ?? 0) ? token : null;
  };
  const api = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname !== "/v1/whoami") return new Response(null, { status: 404 });
      const credential = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
      const token = valid(credential);
      calls.push({ credential, status: token ? 200 : 401 });
      if (!token) return Response.json({ error: "token refused" }, { status: 401 });
      return Response.json({ owner: token.owner, group: token.group, session: token.sessionId });
    },
  });

  return {
    apiUrl: `http://127.0.0.1:${api.port}`,
    apiPort: Number(api.port),
    ca,
    config: { url: `https://127.0.0.1:${issuer.port}/leases`, authorization, policy },
    // Every CLI token minted so far, oldest first.
    tokens: () => [...tokens.values()],
    // Every API call and whether it was accepted.
    calls: () => [...calls],
    accepts: (credential: string) => valid(credential) !== null,
    // The newest generation of a chat that the controller revoked, or 0.
    revoked: (sessionId: string) => revoked.get(sessionId) ?? 0,
    async close() {
      tokens.clear();
      await Promise.all([issuer.stop(true), api.stop(true)]);
    },
  };
}
