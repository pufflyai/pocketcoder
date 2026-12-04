// Live check: a temporary website preview of an app inside an E2B VM. The page, its CSS and a
// live-reload WebSocket load through the preview origin; the app never sees PocketCoder
// credentials. Another tenant cannot open it, it ends with the opening key, and it closes when
// its VM is lost. See e2b-live-fixture.ts for the host it needs.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PocketCoderClient } from "@pstdio/pocketcoder-sdk";
import { e2bLiveFixture, GATEWAY_POLICY } from "./e2b-live-fixture";
import { waitFor } from "./local-process";

const live = await e2bLiveFixture();
const evidence: Record<string, unknown> = {};
const page = `<!doctype html><html><head><title>E2B preview</title><link rel="stylesheet" href="/style.css"></head><body><h1>E2B workspace preview</h1><script>const socket=new WebSocket(location.origin.replace('http','ws')+'/reload');socket.onopen=()=>socket.send('reload');</script></body></html>`;
// A development app on port 3000 with a reload socket. It fails loudly if a platform credential
// reaches it.
const app = `Bun.serve({hostname:'127.0.0.1',port:3000,fetch(req,server){if(server.upgrade(req))return;if(req.headers.has('authorization')||req.headers.get('cookie')?.includes('pc-preview'))return new Response('credential leaked',{status:500});if(new URL(req.url).pathname==='/style.css')return new Response('body{font-family:system-ui}',{headers:{'content-type':'text/css'}});return new Response(${JSON.stringify(page)},{headers:{'content-type':'text/html'}})},websocket:{message(ws,data){ws.send('reloaded:'+data)}}});`;
const scopes = ["templates:read", "workspaces:create", "workspaces:read", "previews:open"] as const;

try {
  // The app runs as a second template service next to the image's session service.
  const template = await live.rivetTemplate((manifest) => {
    manifest.spec.services.web = {
      baseUrl: "http://127.0.0.1:3000",
      required: false,
      healthPath: "/",
      routes: [
        {
          method: "GET",
          path: "/",
          query: [],
          responseMode: "buffered",
          maxRequestBytes: 65_536,
          maxResponseBytes: 1_048_576,
          deadlineSeconds: 60,
        },
      ],
      process: { command: ["bun", "-e", app], env: {} },
    };
    manifest.spec.previews = { web: { port: 3000 } };
  });
  const controller = await live.startController(template.directory);
  const owner = new PocketCoderClient({ baseUrl: controller.baseUrl, apiKey: controller.ownerKey });
  // The image's agent gets expiring model leases from this issuer, as in e2b-rivet.ts.
  const issuer = await fetch(`${controller.baseUrl}/v1/secrets/${GATEWAY_POLICY}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${controller.ownerKey}`, "content-type": "application/json" },
    body: JSON.stringify({ type: "runtime-issuer", value: live.lease.config }),
  });
  assert.ok(issuer.ok, `issuer configuration failed: ${await issuer.text()}`);
  const tenant = async (name: string, minutes: number) => {
    const principal = await owner.principals.create({ name, scopes: [...scopes], templates: ["*"] });
    const issue = (expiresAt: Date) =>
      owner.keys
        .issue(principal.id, {
          request_id: randomUUID(),
          scopes: [...scopes],
          templates: ["*"],
          expires_at: expiresAt.toISOString(),
        })
        .then((result) => new PocketCoderClient({ baseUrl: controller.baseUrl, apiKey: result.token as string }));
    return { client: await issue(new Date(Date.now() + minutes * 60_000)), issue };
  };
  const alice = await tenant("alice", 60);
  const bob = await tenant("bob", 60);

  const workspace = await alice.client.workspaces.create({ externalId: randomUUID(), templateName: template.name });
  await alice.client.workspaces.waitForReady(workspace, 300_000);
  const [vm] = (await live.vms()).map((next) => next.sandboxId);

  // Open, exchange the one-use token for a cookie, then load the page, CSS and reload socket.
  const open = async (client: PocketCoderClient) => {
    const preview = new URL((await client.previews.open(workspace.id, "web")).url);
    const request = (path: string, headers: Record<string, string> = {}) =>
      fetch(`${controller.baseUrl}${path}`, { redirect: "manual", headers: { host: preview.host, ...headers } });
    const exchange = await request(preview.pathname + preview.search);
    const cookie = exchange.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
    assert.equal(exchange.status, 303, "the token exchanges for a cookie");
    assert.equal((await request(preview.pathname + preview.search)).status, 401, "the token is one-use");
    return { preview, cookie, get: (path: string) => request(path, { cookie }) };
  };
  const a = await open(alice.client);
  assert.match(await (await a.get("/")).text(), /E2B workspace preview/);
  assert.match(await (await a.get("/style.css")).text(), /font-family/);
  // The preview origin only reaches the app: controller routes are the app's 404-free page.
  assert.match(await (await a.get("/v1/openapi.json")).text(), /E2B workspace preview/);
  const socket = new WebSocket(controller.baseUrl.replace("http", "ws") + "/reload", {
    headers: { host: a.preview.host, origin: a.preview.origin, cookie: a.cookie },
  } as unknown as string[]);
  const reloaded = await new Promise<string>((resolve, reject) => {
    socket.onopen = () => socket.send("saved");
    socket.onmessage = (event) => resolve(String(event.data));
    socket.onerror = () => reject(new Error("reload socket failed"));
  });
  assert.equal(reloaded, "reloaded:saved", "the reload socket carries messages both ways");
  evidence.loaded = { vm, origin: a.preview.origin, html: true, css: true, websocket: reloaded };

  // Another tenant cannot open the preview, and a cookie for another origin does not work.
  const denied = await bob.client.previews.open(workspace.id, "web").catch((error: unknown) => error);
  assert.ok(denied instanceof Error, "another tenant cannot open the preview");
  evidence.tenantDenied = (denied as { status?: number }).status ?? String(denied);

  // A preview opened with a short-lived key ends with that key.
  const brief = await open(await alice.issue(new Date(Date.now() + 70_000)));
  assert.equal((await brief.get("/")).status, 200);
  await waitFor(async () => (await brief.get("/")).status !== 200, 120_000, "preview expiry");
  evidence.expiry = { statusAfterExpiry: (await brief.get("/")).status };

  // Losing the VM ends the preview; the open cookie stops working.
  await live.kill(vm as string);
  await waitFor(async () => (await a.get("/")).status !== 200, 120_000, "preview closes with its VM");
  evidence.vmLost = { statusAfterLoss: (await a.get("/")).status };
  await alice.client.workspaces.cancel(workspace.id).catch(() => {});
  console.log(JSON.stringify({ revision: await live.revision(), template: template.alias, ...evidence }, null, 2));
} finally {
  await live.close();
}
