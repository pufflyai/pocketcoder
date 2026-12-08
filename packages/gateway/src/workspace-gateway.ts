import { randomUUID } from "node:crypto";
import {
  ConversationListQuerySchema,
  ERROR_CODES,
  type ErrorCode,
  ErrorEnvelopeSchema,
  errorEnvelope,
  LogListQuerySchema,
} from "@pstdio/pocketcoder-contracts";
import type { Connection } from "./settings";

const workspace = "/v1/workspaces";
const template = /^\/v1\/templates\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const workspaceId = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const workspaceRead = new RegExp(`^${workspace}/${workspaceId}(?:/(?:changes|logs|conversation(?:/open)?))?$`, "i");
const workspaceChanges = new RegExp(`^${workspace}/${workspaceId}/changes$`, "i");
const workspaceConversations = new RegExp(`^${workspace}/${workspaceId}/conversations(?:/${workspaceId})?$`, "i");
const workspaceLogs = new RegExp(`^${workspace}/${workspaceId}/logs$`, "i");
const workspaceAttachment = new RegExp(`^${workspace}/${workspaceId}/attachments/${workspaceId}$`, "i");
const executionExports = new RegExp(`^${workspace}/${workspaceId}/executions/${workspaceId}/exports$`, "i");
const workspaceExportContent = new RegExp(`^${workspace}/${workspaceId}/exports/${workspaceId}/content$`, "i");
const uploadHeaders = ["content-type", "content-disposition", "content-length", "x-content-sha256"] as const;
const workspaceConversationPage = new RegExp(
  `^${workspace}/${workspaceId}/(?:conversation|conversations/${workspaceId})$`,
  "i",
);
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
const workspaceAttachmentLimit = 16 * 1024 * 1024;
const responseLimit = 5 * 1024 * 1024;
// JSON escaping can expand a 64 KiB log chunk or 256 KiB message sixfold.
const gatewayLogPageLimit = 12;
const gatewayConversationPageLimit = 3;
class ControllerResponseTooLarge extends Error {}

export function serveWorkspaceGateway(
  fetch: (request: Request) => Promise<Response>,
  address = { hostname: "0.0.0.0", port: 8080 },
) {
  return Bun.serve({
    ...address,
    idleTimeout: 60,
    maxRequestBodySize: workspaceAttachmentLimit,
    fetch(request, server) {
      // An expired key can require two long polls and two issue calls before sending a response.
      if (request.method === "GET" && workspaceChanges.test(new URL(request.url).pathname))
        server.timeout(request, 110);
      return fetch(request);
    },
  });
}

export function isWorkspaceRequest(method: string, pathname: string) {
  if (method === "GET") {
    return (
      pathname === "/v1/templates" ||
      template.test(pathname) ||
      pathname === workspace ||
      pathname === `${workspace}/activity` ||
      workspaceRead.test(pathname) ||
      workspaceConversations.test(pathname) ||
      executionExports.test(pathname) ||
      workspaceExportContent.test(pathname) ||
      executionRead.test(pathname)
    );
  }
  if (method === "PUT") return workspaceAttachment.test(pathname);
  return (
    method === "POST" && (pathname === workspace || workspaceCancel.test(pathname) || executionWrite.test(pathname))
  );
}

export function workspaceJson(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export function workspaceError(
  code: ErrorCode,
  message: string,
  options: { status?: number; details?: Record<string, unknown> } = {},
) {
  return workspaceJson(
    errorEnvelope(code, message, randomUUID(), options.details),
    options.status ?? ERROR_CODES[code],
  );
}

function controllerUnavailable() {
  return workspaceError("relay.upstream_error", "The gateway could not reach the workspace controller.");
}

async function boundedBytes(stream: ReadableStream<Uint8Array>, limit: number) {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return Buffer.concat(chunks, length);
      length += chunk.value.byteLength;
      if (length > limit) {
        // The retry request may still hold the other branch of this stream.
        void reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(chunk.value);
    }
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function controllerRequestUrl(endpoint: string, requestUrl: URL) {
  const target = new URL(endpoint);
  target.pathname = requestUrl.pathname;
  target.search = requestUrl.search;
  const rawLimit = target.searchParams.get("limit") ?? undefined;
  const logs = workspaceLogs.test(target.pathname);
  if (logs || workspaceConversationPage.test(target.pathname)) {
    const schema = logs ? LogListQuerySchema : ConversationListQuerySchema;
    const max = logs ? gatewayLogPageLimit : gatewayConversationPageLimit;
    const limit = schema.shape.limit.safeParse(rawLimit);
    if (limit.success && limit.data > max) target.searchParams.set("limit", String(max));
  }
  return target;
}

type WorkspaceRequest = Pick<Request, "url" | "method" | "body" | "signal"> & {
  headers: Pick<Headers, "get">;
};

function attachmentSize(headers: WorkspaceRequest["headers"]) {
  const value = headers.get("content-length") ?? "";
  const bytes = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(bytes) ? bytes : null;
}

function controllerHeaders(request: WorkspaceRequest, token: string, upload: boolean) {
  const headers = new Headers({ Authorization: `Bearer ${token}` });
  if (upload) {
    for (const name of uploadHeaders) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
  } else if (request.method === "POST") {
    const requestId = request.headers.get("idempotency-key");
    if (requestId) headers.set("Idempotency-Key", requestId);
    if (request.body) headers.set("Content-Type", "application/json");
  }
  return headers;
}

async function workspaceResponse(response: Response, path: string, token: string) {
  if (response.status === 204) return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  if (response.status < 200 || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel();
    return controllerUnavailable();
  }
  if (response.status >= 400 && !response.headers.get("content-type")?.includes("application/json")) {
    await response.body?.cancel();
    return workspaceError("relay.upstream_error", "The workspace controller rejected the request.", {
      status: response.status,
    });
  }
  if (response.status === 200 && workspaceExportContent.test(path)) {
    if (response.headers.get("content-type") !== "application/octet-stream" || !response.body) {
      await response.body?.cancel();
      return controllerUnavailable();
    }
    return streamExport(response.body, token);
  }
  if (!response.body) throw new Error("Missing controller response body.");
  const data = await boundedBytes(response.body, responseLimit);
  if (!data) throw new ControllerResponseTooLarge();
  const result = JSON.parse(data.toString("utf8")) as unknown;
  if (JSON.stringify(result).includes(token)) return controllerUnavailable();
  if (response.status >= 400 && !ErrorEnvelopeSchema.safeParse(result).success) {
    return workspaceError("relay.upstream_error", "The workspace controller rejected the request.", {
      status: response.status,
    });
  }
  return workspaceJson(result, response.status);
}

function streamExport(source: ReadableStream<Uint8Array>, token: string) {
  const withheldBytes = Buffer.byteLength(token) - 1;
  let tail = Buffer.alloc(0);
  const body = source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        // Check across read boundaries before releasing any bytes of the key.
        const buffer = Buffer.concat([tail, chunk]);
        if (buffer.includes(token)) throw new Error("The controller returned a protected credential.");
        const keepFrom = Math.max(0, buffer.length - withheldBytes);
        if (keepFrom) controller.enqueue(buffer.subarray(0, keepFrom));
        tail = buffer.subarray(keepFrom);
      },
      flush(controller) {
        if (tail.length) controller.enqueue(tail);
      },
    }),
  );
  return new Response(body, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function forwardWorkspaceRequest(
  request: WorkspaceRequest,
  key: Connection,
  requestController: (url: string, init: RequestInit) => Promise<Response>,
) {
  const requestUrl = new URL(request.url);
  const target = controllerRequestUrl(key.endpoint, requestUrl);
  const upload = request.method === "PUT" && workspaceAttachment.test(requestUrl.pathname);
  const download = request.method === "GET" && workspaceExportContent.test(requestUrl.pathname);
  const declaredBytes = upload ? attachmentSize(request.headers) : undefined;
  if (declaredBytes === null) return workspaceError("attachment.invalid", "An exact Content-Length is required.");
  try {
    let body: Buffer | undefined;
    if (upload || (request.method === "POST" && request.body)) {
      body = request.body
        ? await boundedBytes(request.body, upload ? workspaceAttachmentLimit : workspaceRequestLimit)
        : Buffer.alloc(0);
      if (!body) {
        return workspaceError("request.body_too_large", "The workspace request exceeds the gateway limit.");
      }
      if (declaredBytes !== undefined && body.byteLength !== declaredBytes) {
        return workspaceError("attachment.invalid", "Content-Length does not match the attachment.");
      }
    }

    const response = await requestController(target.href, {
      method: request.method,
      headers: controllerHeaders(request, key.token, upload),
      body,
      redirect: "error",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(requestTimeout(requestUrl.pathname, download))]),
    });
    return await workspaceResponse(response, requestUrl.pathname, key.token);
  } catch (error) {
    if (error instanceof ControllerResponseTooLarge) {
      return workspaceError("relay.upstream_error", "The controller response exceeds 5 MiB. Request a smaller page.");
    }
    return controllerUnavailable();
  }
}

function requestTimeout(path: string, download: boolean) {
  if (download) return 300_000;
  if (workspaceChanges.test(path)) return 40_000;
  return 8_000;
}
