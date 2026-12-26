import { expect, test } from "bun:test";
import { chromium } from "playwright";
import { waitFor } from "../testing/e2e-test-support";
import { createPreviewFlow } from "./preview-flow-fixture";

const executablePath =
  process.env.POCKETCODER_CHROMIUM_BINARY ??
  Bun.which("chromium") ??
  Bun.which("google-chrome") ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

function application(request: Request) {
  const path = decodeURIComponent(new URL(request.url).pathname);
  if (path === "/")
    return new Response(
      `<iframe sandbox="allow-scripts"></iframe><script>
      addEventListener("message", event => document.title = event.origin + ":" + event.data);
      fetch("/.pc/frames/docs", {method:"POST"}).then(r => r.json()).then(({path}) => {
        document.querySelector("iframe").src = path + "index.html";
      });
    </script>`,
      { headers: { "content-type": "text/html" } },
    );
  const file = (type: string, text: string) =>
    new Response(text, {
      headers: { "content-type": type, "content-security-policy": "sandbox allow-scripts" },
    });
  if (path === "/.pc/frames/docs/index.html")
    return file("text/html", '<script type="module" src="./assets/module.js"></script>');
  if (path === "/.pc/frames/docs/assets/module.js")
    return file(
      "text/javascript",
      `import { name } from "./chunk.js";
      const image = new Image();
      image.src = new URL(name, import.meta.url);
      await image.decode();
      parent.postMessage(image.naturalWidth, "*");`,
    );
  if (path === "/.pc/frames/docs/assets/chunk.js")
    return file("text/javascript", 'export const name = "./café @2x.svg";');
  if (path === "/.pc/frames/docs/assets/café @2x.svg")
    return file("image/svg+xml", '<svg xmlns="http://www.w3.org/2000/svg" width="17" height="9"/>');
}

test("an opaque Chromium frame imports a chunk and decodes a relative image through the supervisor", async () => {
  const browser = await chromium.launch({ executablePath });
  const f = await createPreviewFlow(application);
  try {
    await waitFor(async () => (await f.server.store.getWorkspace(f.workspace.id))?.state === "ready", 5000, "ready");
    const grantId = await f.grant();
    const url = new URL(
      (await f.publicClient.previews.open(f.workspace.id, "web", { session: { mode: "top_level" }, grantId })).url,
    );
    const page = await browser.newPage();
    // Stand in for the HTTPS ingress. Chromium owns cookies, CORS, origin and frame policy.
    const ingress = { host: url.host, "x-forwarded-host": url.host, "x-forwarded-proto": "https" };
    const exchange = await fetch(f.baseUrl + url.pathname + url.search, { headers: ingress, redirect: "manual" });
    const [name, value] = exchange.headers.get("set-cookie")?.split(";")[0]?.split("=") ?? [];
    if (!name || !value) throw new Error("Missing browser session");
    await page.context().addCookies([{ name, value, url: url.origin, secure: true, httpOnly: true, sameSite: "Lax" }]);
    await page.route("**/*", async (route) => {
      const request = route.request();
      const target = new URL(request.url());
      const response = await fetch(f.baseUrl + target.pathname + target.search, {
        method: request.method(),
        redirect: "manual",
        headers: { ...(await request.allHeaders()), ...ingress },
      });
      await route.fulfill({
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: Buffer.from(await response.arrayBuffer()),
      });
    });
    await page.goto(url.origin);
    await page.waitForFunction('document.title !== ""', undefined, { timeout: 4000 });
    expect(await page.title()).toBe("null:17");
  } finally {
    await browser.close();
    await f.close();
  }
});
