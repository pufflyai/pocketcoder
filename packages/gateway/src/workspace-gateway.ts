import { randomUUID } from "node:crypto";
import {
  ERROR_CODES,
  type ErrorCode,
  ErrorEnvelopeSchema,
  errorEnvelope,
  LogListQuerySchema,
} from "@pstdio/pocketcoder-contracts";
import type { Connection } from "./settings";

const workspace = "/v1/workspaces";
const workspaceId = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const workspaceRead = new RegExp(`^${workspace}/${workspaceId}(?:/(?:changes|logs|conversation(?:/open)?))?$`, "i");
const workspaceConversations = new RegExp(`^${workspace}/${workspaceId}/conversations(?:/${workspaceId})?$`, "i");
const workspaceLogs = new RegExp(`^${workspace}/${workspaceId}/logs$`, "i");
const executionRead = new RegExp(
  `^${workspace}/${workspaceId}/(?:execution-runtime|executions/${workspaceId}|requests(?:/${workspaceId})?)$`,
  "i",
);
const executionWrite = new RegExp(
  `^${workspace}/${workspaceId}/(?:requests|executions(?:/${workspaceId}/cancel)?)$`,
  "i",
);
const workspaceCancel = new RegExp(`^${workspace}/${workspaceId}/cancel$`, "i");
export const workspaceRequestLimit = 2 * 1024 * 1024;
const responseLimit = 5 * 1024 * 1024;
// A 64 KiB log chunk can expand sixfold through JSON escaping.
const gatewayLogPageLimit = 12;

export function serveWorkspaceGateway(
  fetch: (request: Request) => Promise<Response>,
  address = { hostname: "0.0.0.0", port: 8080 },
) {
  // Renewal can use separate controller probe and issuance calls before forwarding.
  return Bun.serve({ ...address, idleTimeout: 60, maxRequestBodySize: workspaceRequestLimit, fetch });
}

export function isWorkspaceRequest(method: string, pathname: string) {
  if (method === "GET") {
    return (
      pathname === "/v1/templates" ||
      pathname === workspace ||
      pathname === `${workspace}/activity` ||
      workspaceRead.test(pathname) ||
      workspaceConversations.test(pathname) ||
      executionRead.test(pathname)
    );
  }
  return (
    method === "POST" && (pathname === workspace || workspaceCancel.test(pathname) || executionWrite.test(pathname))
  );
}

export function workspaceJson(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export function workspaceError(code: ErrorCode, message: string, status: number = ERROR_CODES[code]) {
  return workspaceJson(errorEnvelope(code, message, randomUUID()), status);
}

function controllerUnavailable() {
  return workspaceError("relay.upstream_error", "The gateway could not reach the workspace controller.");
}

async function responseJson(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing controller response body.");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return JSON.parse(Buffer.concat(chunks, length).toString("utf8")) as unknown;
      length += chunk.value.byteLength;
      if (length > responseLimit) throw new Error("Controller response is too large.");
      chunks.push(chunk.value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }
}

function controllerRequestUrl(endpoint: string, requestUrl: URL) {
  const target = new URL(endpoint);
  target.pathname = requestUrl.pathname;
  target.search = requestUrl.search;
  if (workspaceLogs.test(target.pathname)) {
    const limit = LogListQuerySchema.shape.limit.safeParse(target.searchParams.get("limit") ?? undefined);
    if (limit.success && limit.data > gatewayLogPageLimit) {
      target.searchParams.set("limit", String(gatewayLogPageLimit));
    }
  }
  return target;
}

export async function forwardWorkspaceRequest(
  request: Pick<Request, "url" | "method" | "arrayBuffer" | "signal"> & {
    headers: Pick<Headers, "get">;
    body: unknown;
  },
  key: Connection,
  requestController: (url: string, init: RequestInit) => Promise<Response>,
) {
  const requestUrl = new URL(request.url);
  const target = controllerRequestUrl(key.endpoint, requestUrl);
  const headers = new Headers({ Authorization: `Bearer ${key.token}` });
  const requestId = request.headers.get("idempotency-key");
  if (requestId && request.method === "POST") headers.set("Idempotency-Key", requestId);
  try {
    let body: ArrayBuffer | undefined;
    if (request.method === "POST" && request.body) {
      body = await request.arrayBuffer();
      if (body.byteLength > workspaceRequestLimit) {
        return workspaceError("request.body_too_large", "The workspace request exceeds the gateway limit.");
      }
      headers.set("Content-Type", "application/json");
    }

    const response = await requestController(target.href, {
      method: request.method,
      headers,
      body,
      redirect: "error",
      signal: AbortSignal.any([
        request.signal,
        AbortSignal.timeout(requestUrl.pathname.endsWith("/changes") ? 40_000 : 8_000),
      ]),
    });
    if (response.status === 204) return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
    if (response.status < 200 || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel();
      return controllerUnavailable();
    }
    if (response.status >= 400 && !response.headers.get("content-type")?.includes("application/json")) {
      await response.body?.cancel();
      return workspaceError("relay.upstream_error", "The workspace controller rejected the request.", response.status);
    }
    const result = await responseJson(response);
    if (JSON.stringify(result).includes(key.token)) return controllerUnavailable();
    if (response.status >= 400 && !ErrorEnvelopeSchema.safeParse(result).success) {
      return workspaceError("relay.upstream_error", "The workspace controller rejected the request.", response.status);
    }
    return workspaceJson(result, response.status);
  } catch {
    return controllerUnavailable();
  }
}
