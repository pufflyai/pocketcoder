import { closeSync, constants, fstatSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { PocketCoderClient } from "@pstdio/pocketcoder-sdk";

export function secureOrigin(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const url = URL.parse(value);
  return url?.protocol === "https:" && url.origin === value;
}

export function deviceCredentialPath() {
  const override = process.env.POCKETCODER_CREDENTIAL_FILE;
  return override ? resolve(override) : join(homedir(), ".config", "pocketcoder", "device.json");
}

function readDeviceSession(path: string, allowMissing = false) {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (
      (allowMissing || !process.env.POCKETCODER_CREDENTIAL_FILE) &&
      (error as NodeJS.ErrnoException).code === "ENOENT"
    ) {
      return undefined;
    }
    throw new Error(`Could not open the PocketCoder credential file at ${path}.`);
  }

  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 8192) throw new Error("The PocketCoder credential file is invalid.");
    if (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)) {
      throw new Error("The PocketCoder credential file must be owned by this user with mode 0600.");
    }
    const value: unknown = JSON.parse(readFileSync(fd, "utf8"));
    if (
      !value ||
      typeof value !== "object" ||
      !("endpoint" in value) ||
      !secureOrigin(value.endpoint) ||
      !("enrollment" in value) ||
      !secureOrigin(value.enrollment) ||
      !("sessionToken" in value) ||
      typeof value.sessionToken !== "string" ||
      !/^pds_[A-Za-z0-9_-]{43}$/.test(value.sessionToken)
    )
      throw new Error("The PocketCoder credential file is invalid. Sign in again.");
    return { endpoint: value.endpoint, enrollment: value.enrollment, token: value.sessionToken };
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error("The PocketCoder credential file is invalid. Sign in again.");
    throw error;
  } finally {
    closeSync(fd);
  }
}

type DeviceSession = NonNullable<ReturnType<typeof readDeviceSession>>;

async function sessionRequest(session: DeviceSession, path: string, method: "POST" | "DELETE") {
  try {
    return await fetch(`${session.enrollment}${path}`, {
      method,
      headers: { authorization: `Bearer ${session.token}` },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error("Could not reach the PocketCoder sign-in service.");
  }
}

async function obtainAccess(session: DeviceSession) {
  const response = await sessionRequest(session, "/v1/device-keys/refresh", "POST");
  if (response.status === 401 || response.status === 403) {
    throw new Error("The PocketCoder device session expired or was revoked. Run pcd auth logout and sign in again.");
  }
  if (!response.ok)
    throw new Error(`The PocketCoder sign-in service could not renew the key (HTTP ${response.status}).`);
  const body: unknown = await response.json().catch(() => undefined);
  if (
    !body ||
    typeof body !== "object" ||
    !("endpoint" in body) ||
    body.endpoint !== session.endpoint ||
    !("token" in body) ||
    typeof body.token !== "string" ||
    !/^pkt_[A-Za-z0-9_-]+$/.test(body.token) ||
    !("expiresAt" in body) ||
    typeof body.expiresAt !== "string"
  )
    throw new Error("The sign-in service returned an invalid PocketCoder credential.");
  const expiry = Date.parse(body.expiresAt);
  if (!Number.isFinite(expiry) || expiry <= Date.now()) {
    throw new Error("The sign-in service returned an expired PocketCoder credential.");
  }
  return { token: body.token, expiry };
}

export function deviceSessionClient(explicitUrl: string | undefined) {
  const session = readDeviceSession(deviceCredentialPath());
  if (!session) return undefined;
  if (explicitUrl && explicitUrl.replace(/\/$/, "") !== session.endpoint) {
    throw new Error(
      "POCKETCODER_URL differs from the saved PocketCoder account. Use that account or supply POCKETCODER_KEY.",
    );
  }

  if (session.endpoint === session.enrollment) {
    return new PocketCoderClient({ baseUrl: session.endpoint, apiKey: session.token });
  }

  let credential: Awaited<ReturnType<typeof obtainAccess>> | undefined;
  let renewal: ReturnType<typeof obtainAccess> | undefined;
  const request: (...args: Parameters<typeof fetch>) => Promise<Response> = async (input, init) => {
    if (!credential || credential.expiry <= Date.now() + 60_000) {
      renewal ??= obtainAccess(session).finally(() => {
        renewal = undefined;
      });
      credential = await renewal;
    }
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${credential.token}`);
    return fetch(input, { ...init, headers, redirect: "error" });
  };
  return new PocketCoderClient({
    baseUrl: session.endpoint,
    apiKey: "",
    fetch: Object.assign(request, { preconnect: fetch.preconnect }),
    webSocket(url, headers) {
      // The terminal command checks the HTTP capability before opening its WebSocket.
      if (!credential || credential.expiry <= Date.now())
        throw new Error("The PocketCoder workspace credential expired.");
      return new WebSocket(url, {
        headers: { ...headers, authorization: `Bearer ${credential.token}` },
      } as unknown as string[]);
    },
  });
}

export async function signOutDevice(localOnly: boolean) {
  const path = deviceCredentialPath();
  if (!localOnly) {
    const session = readDeviceSession(path, true);
    if (!session) return;
    const response = await sessionRequest(session, "/v1/device-session", "DELETE");
    if (!response.ok && response.status !== 401) {
      throw new Error(`The PocketCoder sign-in service could not revoke the device session (HTTP ${response.status}).`);
    }
    const current = readDeviceSession(path, true);
    if (!current || current.token !== session.token || current.enrollment !== session.enrollment) return;
  }
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
