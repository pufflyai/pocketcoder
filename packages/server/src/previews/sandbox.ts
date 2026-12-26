import { ApiError } from "@pstdio/pocketcoder-contracts";
import type { PreviewSessions } from "./sessions";

const prefix = "/.pc/frames/";
const denied = () => new ApiError("auth.invalid_key", "Invalid preview frame.");

export interface FrameRoute {
  publicPath: string;
  upstream: string;
  path: string;
}

function safePath(path: string) {
  try {
    return path.split("/").every((part, index, parts) => {
      if (!part) return index === parts.length - 1;
      const decoded = decodeURIComponent(part);
      return decoded !== "." && decoded !== ".." && /^[\p{L}\p{M}\p{N}_.~@ +()-]+$/u.test(decoded);
    });
  } catch {
    return false;
  }
}

export async function previewRoute(request: Request, url: URL, sessions: PreviewSessions, secret: string) {
  const ordinary = () => sessions.lookup(secret, url.origin);
  if (!url.pathname.startsWith(prefix)) return { session: await ordinary() };
  const path = url.pathname.slice(prefix.length);
  if (request.headers.has("upgrade") || !safePath(path)) throw denied();
  const origin = request.headers.get("origin");
  if (request.method === "POST") {
    if (origin !== url.origin || !/^[\w-]{1,128}$/.test(path)) throw denied();
    const session = await ordinary();
    if (session.mode !== "top_level" || session.name === "display") throw denied();
    return { issued: `${prefix}${await sessions.frameToken(session, secret, path)}/` };
  }
  if (
    !["GET", "HEAD"].includes(request.method) ||
    (origin !== null && origin !== "null") ||
    ["document", "serviceworker"].includes(request.headers.get("sec-fetch-dest") ?? "")
  )
    throw denied();
  const token = path.slice(0, path.indexOf("/"));
  const publicPath = `${prefix}${token}/`;
  if (!/^[\w-]{43}$/.test(token) || !url.pathname.startsWith(publicPath)) throw denied();
  const { session, scope } = sessions.resolveFrame(token, url.origin);
  const upstream = `${prefix}${scope}/`;
  return {
    session,
    frame: { publicPath, upstream, path: upstream + url.pathname.slice(publicPath.length) + url.search },
  };
}

// A catch-all application route must never become readable just because it responds under the reserved prefix.
export function sandboxHeaders(headers: Headers, frame: FrameRoute, request: Request) {
  const policy = headers.get("content-security-policy") ?? "";
  if (!/(?:^|[;,])\s*sandbox(?:\s|[;,]|$)/i.test(policy)) throw denied();
  headers.append("content-security-policy", "sandbox allow-scripts allow-forms allow-popups; frame-ancestors 'self'");
  headers.set("cache-control", "no-store");
  if (request.headers.get("origin") === "null") headers.set("access-control-allow-origin", "null");
  headers.append("vary", "Origin");
  const location = headers.get("location");
  if (!location) return;
  headers.delete("location");
  if (!location.startsWith(frame.upstream)) return;
  const target = location.slice(frame.upstream.length);
  if (safePath(target.split(/[?#]/, 1)[0] ?? "")) headers.set("location", frame.publicPath + target);
}
