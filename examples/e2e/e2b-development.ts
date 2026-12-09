// Use a published PocketCoder desktop image and the host settings in e2b-live-fixture.ts.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { parseWorkloadTemplate, ServerTerminalMessageSchema } from "@pstdio/pocketcoder-contracts";
import { PocketCoderClient } from "@pstdio/pocketcoder-sdk";
import { connectDesktop } from "./desktop-client";
import { e2bLiveFixture } from "./e2b-live-fixture";
import { flag, waitFor } from "./local-process";

async function checkTerminal(baseUrl: string, key: string, id: string) {
  const url = new URL(`/v1/workspaces/${id}/terminal`, baseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(url, { headers: { authorization: `Bearer ${key}` } });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("No terminal output.")), 10_000);
      let output = "";
      function finish(error?: Error) {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      }
      socket.onerror = () => finish(new Error("Terminal connection failed."));
      socket.onclose = () => finish(new Error("Terminal closed before delivering output."));
      socket.onmessage = ({ data }) => {
        const frame = ServerTerminalMessageSchema.parse(JSON.parse(String(data)));
        if (frame.type === "opened") {
          socket.send(
            JSON.stringify({
              type: "input",
              data_b64: Buffer.from("echo pocketcoder-$((300 + 54))\r").toString("base64"),
            }),
          );
        } else if (frame.type === "output") {
          output += Buffer.from(frame.data_b64, "base64").toString();
          if (output.includes("pocketcoder-354")) finish();
        }
      };
    });
  } finally {
    socket.close();
  }
}

const live = await e2bLiveFixture();
try {
  const source = await Bun.file(new URL("../workloads/finite-process.json", import.meta.url)).json();
  const manifest = parseWorkloadTemplate({
    ...source,
    metadata: { name: "e2b-development" },
    spec: {
      ...source.spec,
      image: live.image,
      runtime: { digest: flag("--runtime-digest"), protocol: "pocketcoder.workload/v1" },
      profile: "service",
      network: { mode: "unrestricted" },
      adapters: {},
      operations: {},
      services: {
        desktop: {
          baseUrl: "http://127.0.0.1:3000",
          healthPath: "/",
          routes: [{ method: "GET", path: "/" }],
          process: {
            command: [
              "bun",
              "/opt/pocketcoder/desktop-harness.ts",
              "bun",
              "-e",
              "Bun.serve({hostname:'127.0.0.1',port:3000,fetch:()=>new Response('desktop ready')})",
            ],
          },
        },
      },
      previews: { web: { port: 3000 } },
      terminal: { command: ["/bin/sh", "-i"], cwd: "/tmp" },
      display: { mode: "desktop" },
      lifecycle: { timeouts: { start: "2m", idle: "45s", maxAge: "5m", disconnectGrace: "30s", terminateGrace: "2s" } },
    },
  }).manifest;
  const template = await live.e2bTemplate(manifest);
  const { baseUrl, ownerKey } = await live.startController(template.directory);
  const client = new PocketCoderClient({ baseUrl, apiKey: ownerKey });
  const workspace = await client.workspaces.create({ externalId: randomUUID(), templateName: template.name });
  await client.workspaces.waitForReady(workspace, 120_000);
  const [vm] = await live.vms();
  assert.ok(vm, "the E2B VM is running");
  await checkTerminal(baseUrl, ownerKey, workspace.id);

  const url = new URL((await client.displays.open(workspace.id, false)).url);
  const exchange = await fetch(`${baseUrl}${url.pathname}${url.search}`, {
    redirect: "manual",
    headers: { host: url.host },
  });
  assert.equal(exchange.status, 303, "the display token exchanges for a cookie");
  const cookie = exchange.headers.get("set-cookie")?.split(";", 1)[0];
  assert.ok(cookie);
  const viewer = await connectDesktop(baseUrl, url, cookie);
  try {
    const screenDigest = await viewer.capture();
    await waitFor(async () => (await client.workspaces.get(workspace.id)).state === "expired", 90_000, "idle expiry");
    assert.equal((await client.workspaces.get(workspace.id)).reason_code, "idle_expired");
    assert.ok(await live.gone(vm.sandboxId), "the E2B VM is gone after idle expiry");
    await waitFor(async () => viewer.socket.readyState === WebSocket.CLOSED, 10_000, "display closure");
    console.log(
      JSON.stringify({
        revision: await live.revision(),
        workspace: workspace.id,
        screenDigest,
        idle: "expired",
        vms: 0,
      }),
    );
  } finally {
    viewer.socket.close();
  }
} finally {
  await live.close();
}
