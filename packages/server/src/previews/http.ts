import {
  ApiError,
  PREVIEW_AUTHORIZATION_CHECK_MS,
  PREVIEW_FRAME_BYTES,
  type ProxyRequest,
  previewCookies,
  previewRequestHeaders,
  previewResponseHeaders,
} from "@pstdio/pocketcoder-contracts";
import type { Hub } from "../control-channel/hub";
import { type FrameRoute, sandboxHeaders } from "./sandbox";
import type { PreviewSession, PreviewSessions } from "./sessions";

async function boundedBody(request: Request, signal: AbortSignal) {
  const reader = request.body?.getReader();
  if (!reader) return undefined;
  let stop!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
  });
  signal.addEventListener("abort", stop, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const next = await Promise.race([reader.read(), aborted]);
      if (next.done) break;
      size += next.value.byteLength;
      if (size > PREVIEW_FRAME_BYTES) {
        throw new ApiError("relay.body_too_large", "Preview body exceeds 64 KiB.");
      }
      chunks.push(next.value);
    }
    signal.throwIfAborted();
    return size ? Buffer.concat(chunks).toString("base64") : undefined;
  } finally {
    signal.removeEventListener("abort", stop);
    // Cancelling Bun's incoming body here resets the socket before denial headers reach the client.
    reader.releaseLock();
  }
}

// A database lookup can stall even after the relay has been cancelled.
async function authorize(sessions: PreviewSessions, session: PreviewSession, signal: AbortSignal) {
  signal.throwIfAborted();
  const stopped = Promise.withResolvers<never>();
  const cancel = () => stopped.reject(signal.reason);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    await Promise.race([sessions.authorize(session), stopped.promise]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

function watchAuthorization(sessions: PreviewSessions, session: PreviewSession, signal: AbortSignal, stop: () => void) {
  let checking = false;
  const timer = setInterval(async () => {
    if (checking) return;
    checking = true;
    try {
      await authorize(sessions, session, signal);
    } catch {
      stop();
    } finally {
      checking = false;
    }
  }, PREVIEW_AUTHORIZATION_CHECK_MS);
  timer.unref();
  return timer;
}

export async function previewHttp(
  request: Request,
  session: PreviewSession,
  sessions: PreviewSessions,
  hub: Hub,
  release: () => void,
  framing = "frame-ancestors 'none'",
  frame?: FrameRoute,
) {
  const url = new URL(request.url);
  const deadline = Math.max(1, Math.min(300_000, session.expires - Date.now()));
  const limit = AbortSignal.timeout(deadline);
  const lifetime = AbortSignal.any([request.signal, limit]);
  const abort = new AbortController();
  const signal = AbortSignal.any([lifetime, abort.signal]);
  const stop = () => abort.abort();
  const untrack = sessions.track(session, stop);
  const timer = watchAuthorization(sessions, session, signal, stop);
  const finish = () => {
    clearInterval(timer);
    untrack();
    release();
  };
  try {
    const bodyB64 = await boundedBody(request, signal);
    // Permission can change while the body arrives, before the next periodic check.
    await authorize(sessions, session, signal);
    signal.throwIfAborted();
    const requestHeaders = previewRequestHeaders(request.headers);
    if (frame) delete requestHeaders.cookie;
    const response = await hub.relayStream(
      session.workspaceId,
      {
        service: `pc-preview:${session.name}`,
        method: request.method as ProxyRequest["method"],
        path: frame?.path ?? url.pathname + url.search,
        query: {},
        headers: requestHeaders,
        body_b64: bodyB64,
        deadline_ms: deadline,
      },
      16 * 1024 * 1024,
      signal,
    );
    if (!response.body || response.error_code)
      throw new ApiError("workspace.disconnected", "Preview service is unavailable.");
    const reader = response.body.getReader();
    void reader.closed.then(finish, finish);
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          try {
            await authorize(sessions, session, signal);
            const next = await reader.read();
            if (next.done) {
              controller.close();
              finish();
            } else controller.enqueue(next.value);
          } catch (error) {
            controller.error(error);
            stop();
            finish();
          }
        },
        cancel() {
          stop();
          finish();
        },
      },
      { highWaterMark: 0 },
    );
    const headers = new Headers(previewResponseHeaders(new Headers(response.headers), frame?.path));
    if (frame) sandboxHeaders(headers, frame, request);
    else {
      for (const cookie of previewCookies(new Headers((response.cookies ?? []).map((value) => ["set-cookie", value]))))
        headers.append("set-cookie", cookie);
      // Separate CSP policies intersect, so the app's restrictions cannot be weakened.
      headers.append("content-security-policy", framing);
    }
    const frameOptions = headers.get("x-frame-options")?.trim().toUpperCase();
    if (frameOptions === "DENY") headers.append("content-security-policy", "frame-ancestors 'none'");
    if (frameOptions === "SAMEORIGIN") headers.append("content-security-policy", "frame-ancestors 'self'");
    headers.set("referrer-policy", "no-referrer");
    headers.set("x-content-type-options", "nosniff");
    const status = response.status ?? 200;
    if (request.method === "HEAD" || [204, 205, 304].includes(status)) {
      await reader.cancel();
      finish();
      return new Response(null, { status, headers });
    }
    return new Response(body, { status, headers });
  } catch (error) {
    stop();
    finish();
    // Revocation must report the same denial while reading a body or waiting for upstream headers.
    try {
      await authorize(sessions, session, lifetime);
    } catch (denial) {
      if (limit.aborted) throw new ApiError("relay.deadline_exceeded", "Preview authorization timed out.");
      throw denial;
    }
    throw error;
  }
}
