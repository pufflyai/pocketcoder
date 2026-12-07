import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli-test-support";

test("workspace commands renew a saved device session and logout revokes it", async () => {
  const directory = mkdtempSync(join(tmpdir(), "pocketcoder-device-"));
  const file = join(directory, "device.json");
  const cert = join(directory, "cert.pem");
  const key = join(directory, "key.pem");
  const calls: string[] = [];
  let server: ReturnType<typeof Bun.serve> | undefined;
  let delayLogout = false;
  const revokeStarted = Promise.withResolvers<void>();
  const finishRevoke = Promise.withResolvers<void>();
  try {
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
    if (generated.exitCode) throw new Error("Could not create the local TLS certificate.");
    server = Bun.serve({
      hostname: "localhost",
      port: 0,
      tls: { cert: Bun.file(cert), key: Bun.file(key) },
      async fetch(request) {
        const path = new URL(request.url).pathname;
        const credential = request.headers.get("authorization");
        calls.push(`${request.method} ${path} ${credential}`);
        if (path === "/v1/device-keys/refresh") {
          return Response.json({
            endpoint: new URL(request.url).origin,
            token: "pkt_fresh",
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          });
        }
        if (path === "/v1/device-session") {
          if (delayLogout) {
            revokeStarted.resolve();
            await finishRevoke.promise;
          }
          return new Response(null, { status: 204 });
        }
        return Response.json({ items: [], next_cursor: null });
      },
    });
    writeFileSync(
      file,
      JSON.stringify({
        endpoint: server.url.origin,
        enrollment: server.url.origin,
        sessionToken: `pds_${"a".repeat(43)}`,
      }),
      { mode: 0o600 },
    );
    const envFile = join(directory, "account.env");
    writeFileSync(envFile, `POCKETCODER_CREDENTIAL_FILE=${file}\n`);
    const args = ["--env-file", envFile];
    const env = { POCKETCODER_CREDENTIAL_FILE: undefined, NODE_EXTRA_CA_CERTS: cert };
    const listed = await runCli([...args, "workspaces", "list"], { env });
    expect(listed.exitCode).toBe(0);
    expect(listed.output).toContain("(no workspaces)");
    const mismatch = await runCli([...args, "workspaces", "list"], {
      env: { ...env, POCKETCODER_URL: "https://other.invalid" },
    });
    expect(mismatch.exitCode).toBe(1);
    expect((await runCli([...args, "auth", "logout"], { env })).exitCode).toBe(0);
    expect(existsSync(file)).toBe(false);
    writeFileSync(file, "{", { mode: 0o600 });
    expect((await runCli([...args, "auth", "logout", "--local-only"], { env })).exitCode).toBe(0);
    expect(existsSync(file)).toBe(false);
    expect(calls).toEqual([
      `POST /v1/device-keys/refresh Bearer pds_${"a".repeat(43)}`,
      "GET /v1/workspaces Bearer pkt_fresh",
      `DELETE /v1/device-session Bearer pds_${"a".repeat(43)}`,
    ]);
    delayLogout = true;
    const profile = { endpoint: server.url.origin, enrollment: server.url.origin };
    writeFileSync(file, JSON.stringify({ ...profile, sessionToken: `pds_${"a".repeat(43)}` }), { mode: 0o600 });
    const inFlight = runCli([...args, "auth", "logout"], { env });
    await Promise.race([
      revokeStarted.promise,
      inFlight.then(() => {
        throw new Error("Logout exited before attempting revocation.");
      }),
    ]);
    const local = await runCli([...args, "auth", "logout", "--local-only"], { env });
    expect(local.exitCode).toBe(0);
    writeFileSync(file, JSON.stringify({ ...profile, sessionToken: `pds_${"b".repeat(43)}` }), { mode: 0o600 });
    finishRevoke.resolve();
    expect((await inFlight).exitCode).toBe(0);
    expect(existsSync(file)).toBe(true);
  } finally {
    finishRevoke.resolve();
    await server?.stop(true);
    rmSync(directory, { recursive: true, force: true });
  }
});
