import type {
  AgentFrame,
  ExecSpec,
  ProxyRequest,
  TemplateService,
  TemplateServiceRoute,
} from "@pstdio/pocketcoder-contracts";
import { previewTarget } from "@pstdio/pocketcoder-contracts";
import type { FetchLike } from "./proxy-stream";

type SendFrame = (type: AgentFrame["type"], payload: unknown) => boolean;

export async function relayProxyRequest(
  request: ProxyRequest,
  callbacks: {
    exec(): ExecSpec | null;
    isQuiescing(): boolean;
    send: SendFrame;
    relayStream(request: ProxyRequest, service: TemplateService, route: TemplateServiceRoute): Promise<void>;
    fetch?: FetchLike;
  },
) {
  const exec = callbacks.exec();
  if (request.service.startsWith("pc-preview:")) return relayPreview(request, callbacks);
  const service = exec?.services[request.service];
  const route = service?.routes.find(
    (candidate) => candidate.method === request.method && candidate.path === request.path,
  );
  if (!service || !route) {
    callbacks.send("proxy_response", {
      request_id: request.request_id,
      headers: {},
      error_code: "unreachable",
    });
    return;
  }
  if (route.responseMode === "stream") {
    await callbacks.relayStream(request, service, route);
    return;
  }
  const beginsOperation = request.method === "POST" && request.path === "/executions/accept";
  if (callbacks.isQuiescing() && beginsOperation) {
    callbacks.send("proxy_response", {
      request_id: request.request_id,
      status: 409,
      headers: { "content-type": "application/json" },
      body_b64: Buffer.from(JSON.stringify({ error: "workspace is quiescing" })).toString("base64"),
    });
    return;
  }
  const url = new URL(request.path, service.baseUrl);
  for (const [key, value] of Object.entries(request.query)) url.searchParams.set(key, value);
  try {
    const response = await (callbacks.fetch ?? fetch)(url, {
      method: request.method,
      headers: request.headers,
      ...(request.body_b64 ? { body: Buffer.from(request.body_b64, "base64") } : {}),
      signal: AbortSignal.timeout(request.deadline_ms),
    });
    const body = Buffer.from(await response.arrayBuffer());
    if (body.byteLength > route.maxResponseBytes) {
      callbacks.send("proxy_response", {
        request_id: request.request_id,
        headers: {},
        error_code: "too_large",
      });
      return;
    }
    callbacks.send("proxy_response", {
      request_id: request.request_id,
      status: response.status,
      headers: response.headers.get("content-type")
        ? { "content-type": response.headers.get("content-type") as string }
        : {},
      ...(body.byteLength > 0 ? { body_b64: body.toString("base64") } : {}),
    });
  } catch (error) {
    callbacks.send("proxy_response", {
      request_id: request.request_id,
      headers: {},
      error_code: error instanceof Error && error.name === "TimeoutError" ? "deadline" : "unreachable",
    });
  }
}

async function relayPreview(request: ProxyRequest, callbacks: Parameters<typeof relayProxyRequest>[1]) {
  const exec = callbacks.exec();

  const preview = exec?.previews?.[request.service.slice(11)];
  if (!preview || callbacks.isQuiescing()) {
    callbacks.send("proxy_stream_end", { request_id: request.request_id, error_code: "unreachable" });
    return;
  }
  const url = previewTarget(preview.port, request.path);
  await callbacks.relayStream(
    request,
    { baseUrl: url.origin, required: false, healthPath: "/", routes: [] },
    {
      method: "GET",
      path: url.pathname,
      query: [],
      responseMode: "stream",
      maxRequestBytes: 65536,
      maxResponseBytes: 16 * 1024 * 1024,
      deadlineSeconds: 300,
    },
  );
}
