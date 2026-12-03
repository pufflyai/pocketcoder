import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export async function rivetPiModel(directory: string, model: string, env: NodeJS.ProcessEnv) {
  const url = env.RIVET_PI_GATEWAY_URL;
  const file = env.RIVET_PI_BEARER_FILE;
  if (!url && !file) return;
  if (!url || !file || !/^\/run\/pocketcoder\/secrets\/leases\/[a-zA-Z0-9_/-]+$/.test(file))
    throw new Error("Rivet Pi needs a model gateway URL and a workspace credential slot.");
  const agentDir = join(directory, "pi");
  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  const server = modelRelay(url, file);
  try {
    await Bun.write(
      join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          openai: {
            baseUrl: `http://127.0.0.1:${server.port}/v1`,
            api: "openai-completions",
            apiKey: "pocketcoder-gateway",
            models: [
              {
                id: model,
                name: model,
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 128_000,
                maxTokens: 16_384,
              },
            ],
          },
        },
      }),
    );
  } catch (error) {
    await server.stop(true);
    throw error;
  }
  return { env: { PI_CODING_AGENT_DIR: agentDir }, close: () => server.stop(true) };
}

export function modelRelay(url: string, file: string) {
  const upstream = new URL(url);
  if (
    !["http:", "https:"].includes(upstream.protocol) ||
    upstream.username ||
    upstream.password ||
    upstream.search ||
    upstream.hash
  )
    throw new Error("Rivet Pi needs a model gateway URL without credentials, a query string, or a fragment.");
  upstream.pathname = `${upstream.pathname.replace(/\/$/, "")}/chat/completions`;
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/chat/completions")
        return new Response("Not found", { status: 404 });
      // Pi may cache API keys for its whole process. Read the renewable lease
      // for each model call instead so long conversations keep using fresh authority.
      const bearer = (await readFile(file, "utf8").catch(() => "")).split("\n", 1)[0]?.trim();
      if (!bearer) return new Response("Model credential is unavailable", { status: 503 });
      const response = await fetch(upstream, {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        body: request.body,
        redirect: "error",
        signal: request.signal,
      });
      const contentType = response.headers.get("content-type");
      return new Response(response.body, {
        status: response.status,
        ...(contentType ? { headers: { "content-type": contentType } } : {}),
      });
    },
  });
}
