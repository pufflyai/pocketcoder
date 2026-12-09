import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname } from "node:path";
import * as oidc from "openid-client";
import { z } from "zod";
import { deviceCredentialPath, secureOrigin } from "./device-session";

const metadataSchema = z.object({ issuer: z.url({ protocol: /^https$/ }), clientId: z.string().min(1) });
const loginSchema = z.object({
  endpoint: z.string().refine(secureOrigin),
  sessionToken: z.string().regex(/^pds_[A-Za-z0-9_-]{43}$/),
});

function openBrowser(url: string) {
  const commands: Record<string, string> = { darwin: "open", win32: "rundll32.exe" };
  const command = commands[process.platform] ?? "xdg-open";
  const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
  const browser = spawn(command, args, { stdio: "ignore", detached: true });
  browser.on("error", () => undefined);
  browser.unref();
}

export async function signInDevice(origin: string, browser: boolean) {
  origin = origin.replace(/\/$/, "");
  if (!secureOrigin(origin)) throw new Error("Enter an HTTPS origin for the sign-in service.");
  const path = deviceCredentialPath();
  const credentialsExist = "A credential file already exists. Run pcd auth logout first.";
  if (existsSync(path)) throw new Error(credentialsExist);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const fetchOptions = { redirect: "error", signal: AbortSignal.timeout(10_000) } as const;
  const metadata = await fetch(`${origin}/v1/login-config`, fetchOptions);
  if (!metadata.ok) throw new Error("Could not load the PocketCoder sign-in configuration.");
  const { issuer, clientId } = metadataSchema.parse(await metadata.json());
  const clientSecret = process.env.OIDC_DESKTOP_CLIENT_SECRET;
  const authentication = clientSecret ? oidc.ClientSecretPost(clientSecret) : oidc.None();
  const client = await oidc.discovery(new URL(issuer), clientId, undefined, authentication, { timeout: 10 });
  const verifier = oidc.randomPKCECodeVerifier();
  const challenge = await oidc.calculatePKCECodeChallenge(verifier);
  const state = oidc.randomState();
  const nonce = oidc.randomNonce();
  const result = Promise.withResolvers<void>();
  let receivedCallback = false;
  let redirect: URL;

  async function completeSignIn(callback: URL) {
    const token = await oidc.authorizationCodeGrant(client, callback, {
      pkceCodeVerifier: verifier,
      expectedState: state,
      expectedNonce: nonce,
    });
    if (!token.id_token) throw new Error("The identity provider did not return an ID token.");
    const enrollment = await fetch(`${origin}/v1/device-keys`, {
      method: "POST",
      headers: { authorization: `Bearer ${token.id_token}` },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (enrollment.status === 403) throw new Error("This account has not been enrolled.");
    if (!enrollment.ok) throw new Error(`PocketCoder sign-in returned HTTP ${enrollment.status}.`);
    const { endpoint, sessionToken } = loginSchema.parse(await enrollment.json());
    if (endpoint !== origin) throw new Error("The sign-in service returned a different gateway origin.");
    await writeFile(path, JSON.stringify({ endpoint, enrollment: origin, sessionToken }), { flag: "wx", mode: 0o600 });
  }

  const listener = createServer(async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    const callback = new URL(request.url ?? "/", redirect.origin);
    if (request.method !== "GET" || callback.pathname !== "/callback" || callback.origin !== redirect.origin) {
      response.writeHead(404).end("Not found.");
      return;
    }
    if (callback.searchParams.get("state") !== state || receivedCallback) {
      response.writeHead(400).end("Sign-in request did not match.");
      return;
    }
    receivedCallback = true;
    try {
      await completeSignIn(callback);
      response.end("Signed in to PocketCoder. You can close this tab.");
      result.resolve();
    } catch (error) {
      response.writeHead(400).end("PocketCoder sign-in failed. Check the terminal.");
      if ((error as NodeJS.ErrnoException)?.code === "EEXIST") {
        result.reject(new Error(credentialsExist));
      } else {
        result.reject(
          error instanceof Error && error.constructor === Error
            ? error
            : new Error("Could not complete browser sign-in."),
        );
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Could not open the sign-in callback.");
  redirect = new URL(`http://127.0.0.1:${address.port}/callback`);
  const timeout = setTimeout(() => result.reject(new Error("Sign-in timed out. Start a new sign-in.")), 300_000);
  try {
    const url = oidc.buildAuthorizationUrl(client, {
      scope: "openid email",
      redirect_uri: redirect.href,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
      nonce,
    });
    console.log(`Open this URL in the browser on this device:\n${url}`);
    if (browser) openBrowser(url.href);
    await result.promise;
    console.log(`PocketCoder session saved to ${path}.`);
  } finally {
    clearTimeout(timeout);
    listener.close();
  }
}
