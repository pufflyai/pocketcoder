import { expect, spyOn, test } from "bun:test";
import { SERVER_IDLE_TIMEOUT_SECONDS } from "../observability/server-timing";
import { waitFor } from "../testing/e2e-test-support";
import { createPreviewFlow } from "./preview-flow-fixture";

test("the relay deadline governs a cold preview build that outlasts the controller socket idle limit", async () => {
  const f = await createPreviewFlow(async (request) => {
    if (new URL(request.url).pathname.endsWith("/stream"))
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(65536));
          },
        }),
        { headers: { "content-security-policy": "sandbox allow-scripts" } },
      );
    await Bun.sleep(5100);
    return new Response("built", { headers: { "content-security-policy": "sandbox allow-scripts" } });
  }, 1);
  try {
    await waitFor(async () => (await f.server.store.getWorkspace(f.workspace.id))?.state === "ready", 5000, "ready");
    const grantId = await f.grant();
    const url = new URL(
      (await f.publicClient.previews.open(f.workspace.id, "web", { session: { mode: "top_level" }, grantId })).url,
    );
    const ingress = { host: url.host, "x-forwarded-host": url.host, "x-forwarded-proto": "https" };
    const exchange = await fetch(f.baseUrl + url.pathname + url.search, { headers: ingress, redirect: "manual" });
    const cookie = exchange.headers.get("set-cookie")?.split(";")[0] ?? "";
    const response = await fetch(`${f.baseUrl}/.pc/frames/docs`, {
      method: "POST",
      headers: { ...ingress, cookie, origin: url.origin },
    });
    const { path } = (await response.json()) as { path: string };
    const timeout = spyOn(f.listener, "timeout");
    const files = await Promise.all([
      fetch(`${f.baseUrl}/data`, { headers: { ...ingress, cookie } }),
      fetch(`${f.baseUrl + path}module.js`, { headers: { ...ingress, origin: "null" } }),
    ]);
    for (const file of files) expect(await file.text()).toBe("built");
    const stream = await fetch(`${f.baseUrl + path}stream`, { headers: ingress });
    // A client may stop reading here, before the next body pull or grant check.
    for (const path of ["/data", "module.js", "/stream"]) {
      expect(timeout.mock.calls.filter(([req]) => req.url.endsWith(path)).map(([, seconds]) => seconds)).toEqual([
        0,
        SERVER_IDLE_TIMEOUT_SECONDS,
      ]);
    }
    await f.server.store.previewGrants.revoke(grantId, new Date());
    await expect(stream.arrayBuffer()).rejects.toThrow();
    timeout.mockRestore();
  } finally {
    await f.close();
  }
}, 10000);
