import { afterAll, beforeAll, expect, test } from "bun:test";
import type { AgentSandboxSpec } from "@pstdio/pocketcoder-contracts";
import { servePackage } from "../testing/agentos-package";
import { openSandbox } from "./agentos-sandbox";

// A stand-in CLI: it calls the API named in its environment with the token in its token file.
const CLI = `
const token = require("node:fs").readFileSync(process.env.STAND_IN_TOKEN_FILE, "utf8").trim();
fetch(process.env.STAND_IN_API_URL, { headers: { authorization: "Bearer " + token } })
  .then(async (r) => console.log(r.status, await r.text()))
  .catch((error) => { console.log("unreachable", String(error)); process.exitCode = 2; });`;

let cli: Awaited<ReturnType<typeof servePackage>>;
let api: Bun.Server<undefined>;
let apiPort = 0;
const env = () => ({ STAND_IN_API_URL: `http://127.0.0.1:${apiPort}/whoami`, STAND_IN_TOKEN_FILE: "/tmp/token" });
const unrestricted: AgentSandboxSpec["network"] = { mode: "unrestricted" };

beforeAll(async () => {
  cli = await servePackage("stand-in-cli", "1.0.0", { "stand-in": CLI });
  api = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (r) => new Response(`hello ${r.headers.get("authorization")}`),
  });
  apiPort = api.port ?? 0;
});
afterAll(async () => {
  await cli?.close();
  await api?.stop(true);
});

async function run(spec: AgentSandboxSpec, loopbackPorts: number[], command: string) {
  const workspace = await openSandbox(spec, { loopbackPorts });
  try {
    await workspace.install();
    await workspace.sandbox.writeFile("/tmp/token", "lease-1");
    return await workspace.sandbox.exec(command, { cwd: "/workspace", env: env() });
  } finally {
    await workspace.dispose();
  }
}

test("a pinned package's command is on the agent's PATH and calls its API with the leased token", async () => {
  const spec = { network: unrestricted, packages: [cli.declaration] };
  expect((await run(spec, [apiPort], "command -v stand-in")).stdout.trim()).toBe("/opt/agentos/bin/stand-in");
  const called = await run(spec, [apiPort], "stand-in");
  expect(called.stdout.trim()).toBe("200 hello Bearer lease-1");
}, 60_000);

test("the sandbox refuses a package whose bytes, name, version or commands differ from the template", async () => {
  const wrong = [
    { ...cli.declaration, digest: `sha256:${"0".repeat(64)}` },
    { ...cli.declaration, name: "other-cli" },
    { ...cli.declaration, version: "2.0.0" },
    { ...cli.declaration, commands: ["stand-in", "extra"] },
  ];
  for (const pkg of wrong) {
    const workspace = await openSandbox({ network: unrestricted, packages: [pkg] }, { loopbackPorts: [] });
    try {
      await expect(workspace.install()).rejects.toThrow();
    } finally {
      await workspace.dispose();
    }
  }
}, 60_000);

test("the agent reaches only what the template's network policy and the worker allow", async () => {
  const restricted: AgentSandboxSpec["network"] = {
    mode: "restricted",
    allow: [{ domain: "api.example.com", ports: [443], allowPrivate: false }],
  };
  // Not on the allowlist, even though the worker opens the port.
  expect((await run({ network: restricted, packages: [cli.declaration] }, [apiPort], "stand-in")).exitCode).toBe(2);
  // The worker's own loopback is private unless the worker opens the port.
  expect((await run({ network: unrestricted, packages: [cli.declaration] }, [], "stand-in")).exitCode).toBe(2);
}, 60_000);
