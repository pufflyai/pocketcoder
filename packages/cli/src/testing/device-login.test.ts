import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCli } from "./cli-test-support";

const clientId = "cli-browser-fixture";
const deviceToken = `pds_${"a".repeat(43)}`;
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

function signedToken(issuer: string, nonce: string) {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "RS256", kid: "fixture" });
  const payload = encode({ iss: issuer, aud: clientId, sub: "user", iat: now, exp: now + 60, nonce });
  const input = `${header}.${payload}`;
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url")}`;
}

function createFixture(cert: string, key: string) {
  let authorization: URL;
  let token: string;
  const server = Bun.serve({
    hostname: "localhost",
    port: 0,
    tls: { cert: Bun.file(cert), key: Bun.file(key) },
    async fetch(request) {
      const { pathname, origin } = new URL(request.url);
      switch (pathname) {
        case "/v1/login-config":
          return Response.json({ issuer: origin, clientId });
        case "/.well-known/openid-configuration":
          return Response.json({
            issuer: origin,
            authorization_endpoint: `${origin}/authorize`,
            token_endpoint: `${origin}/token`,
            jwks_uri: `${origin}/jwks`,
            id_token_signing_alg_values_supported: ["RS256"],
            token_endpoint_auth_methods_supported: ["none"],
            response_types_supported: ["code"],
            subject_types_supported: ["public"],
          });
        case "/jwks":
          return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "fixture", alg: "RS256" }] });
        case "/token": {
          const body = new URLSearchParams(await request.text());
          const challenge = createHash("sha256")
            .update(body.get("code_verifier") ?? "")
            .digest("base64url");
          if (challenge !== authorization.searchParams.get("code_challenge") || body.get("code") !== "fixture-code") {
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          }
          token = signedToken(origin, authorization.searchParams.get("nonce") ?? "");
          return Response.json({ access_token: "fixture-access", token_type: "Bearer", id_token: token });
        }
        case "/v1/device-keys":
          if (request.headers.get("authorization") !== `Bearer ${token}`) return new Response(null, { status: 401 });
          return Response.json({ endpoint: origin, sessionToken: deviceToken }, { status: 201 });
        default:
          return new Response(null, { status: 404 });
      }
    },
  });
  return {
    server,
    setAuthorization: (url: URL) => {
      authorization = url;
    },
  };
}

async function waitForAuthorization(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let output = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        output += `${decoder.decode()}\n`;
      } else {
        output += decoder.decode(chunk.value, { stream: true });
      }
      const link = /^(https:\/\/[^\r\n]+\/authorize\?[^\r\n]+)\r?\n/m.exec(output);
      if (link?.[1]) return new URL(link[1]);
      if (chunk.done) throw new Error("The CLI exited before printing the browser URL.");
    }
  } finally {
    reader.releaseLock();
  }
}

test("the browser fixture waits for the full authorization URL line", async () => {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode("https://localhost/authorize?client_id=fixture"));
      controller.enqueue(encoder.encode("&state=state-fixture\n"));
      controller.close();
    },
  });
  const authorization = await waitForAuthorization(stream);
  expect(authorization.searchParams.get("state")).toBe("state-fixture");
});

test("pcd auth login completes the browser callback and saves only the device session", async () => {
  const folder = mkdtempSync(join(tmpdir(), "pcd-login-"));
  const cert = join(folder, "cert.pem");
  const key = join(folder, "key.pem");
  const credentials = join(folder, "session.json");
  const envFile = join(folder, "empty.env");
  writeFileSync(envFile, "");
  const generated = Bun.spawnSync([
    "openssl",
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=localhost",
    "-addext",
    "subjectAltName=DNS:localhost",
    "-keyout",
    key,
    "-out",
    cert,
  ]);
  if (generated.exitCode) throw new Error("Could not create the fixture certificate.");
  const { server, setAuthorization } = createFixture(cert, key);
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      resolve(import.meta.dir, "../index.ts"),
      "--env-file",
      envFile,
      "auth",
      "login",
      server.url.origin,
      "--no-browser",
    ],
    {
      env: {
        ...process.env,
        POCKETCODER_CREDENTIAL_FILE: credentials,
        NODE_EXTRA_CA_CERTS: cert,
        OIDC_DESKTOP_CLIENT_SECRET: undefined,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  try {
    const authorization = await waitForAuthorization(child.stdout);
    setAuthorization(authorization);
    expect(authorization.searchParams.get("scope")).toBe("openid email");
    expect(authorization.searchParams.get("code_challenge_method")).toBe("S256");
    const callback = new URL(authorization.searchParams.get("redirect_uri") ?? "");
    callback.searchParams.set("code", "fixture-code");
    callback.searchParams.set("state", "wrong-state");
    expect((await fetch(callback)).status).toBe(400);
    callback.searchParams.set("state", authorization.searchParams.get("state") ?? "");
    expect((await fetch(callback)).status).toBe(200);
    expect(await child.exited).toBe(0);
    expect(JSON.parse(readFileSync(credentials, "utf8"))).toEqual({
      endpoint: server.url.origin,
      enrollment: server.url.origin,
      sessionToken: deviceToken,
    });
    expect(statSync(credentials).mode & 0o777).toBe(0o600);
    const retry = await runCli(["auth", "login", "https://gateway.invalid", "--no-browser"], {
      env: { POCKETCODER_CREDENTIAL_FILE: credentials },
    });
    expect(retry.exitCode).toBe(1);
    expect(retry.output).toContain("Run pcd auth logout first");
  } finally {
    child.kill();
    await server.stop(true);
    rmSync(folder, { force: true, recursive: true });
  }
});
