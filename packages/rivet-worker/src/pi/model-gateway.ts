// Pi reaches the template's model gateway from the worker. Each conversation is its own managed
// session with its own expiring lease, so each gets its own provider that reads that lease.
import { createProvider, type Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";

export type ModelGateway = { url: string; model: string; bearerFile?: string; instructions?: string };

// The template names the service's env keys; the controller replaces the credential slot with its lease path.
export function modelGatewayOf(env: Record<string, string>): ModelGateway {
  const url = env.PI_GATEWAY_URL;
  const model = env.PI_GATEWAY_MODEL;
  if (!url || !model) throw new Error("A Pi session needs PI_GATEWAY_URL and PI_GATEWAY_MODEL.");
  return {
    url,
    model,
    bearerFile: env.PI_GATEWAY_BEARER_FILE,
    instructions: env.PI_AGENT_INSTRUCTIONS,
  };
}

export const providerOf = (sessionId: string) => `session-${sessionId}`;

// A managed workspace receives leases only for its sessions, each in that session's own folder.
const sessionLease = (bearerFile: string, sessionId: string) =>
  bearerFile.replace("/leases/", `/leases/sessions/${sessionId}/`);

export function sessionProvider(
  gateway: ModelGateway,
  sessionId: string,
  readFile: (path: string) => Promise<Uint8Array>,
) {
  const id = providerOf(sessionId);
  const model: Model<"openai-completions"> = {
    id: gateway.model,
    name: gateway.model,
    api: "openai-completions",
    provider: id,
    baseUrl: gateway.url,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 16_384,
  };
  const { bearerFile } = gateway;
  return createProvider({
    id,
    name: "PocketCoder model gateway",
    baseUrl: gateway.url,
    auth: {
      apiKey: {
        name: "PocketCoder session lease",
        // Read for every model call, so a renewed lease is used at once and a removed one stops access.
        resolve: async () => {
          if (!bearerFile) return { auth: {} };
          const lease = new TextDecoder().decode(await readFile(sessionLease(bearerFile, sessionId))).trim();
          return { auth: { apiKey: lease } };
        },
      },
    },
    models: [model],
    api: openAICompletionsApi(),
  });
}
