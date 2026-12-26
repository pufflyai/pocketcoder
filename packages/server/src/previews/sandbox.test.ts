import { expect, spyOn, test } from "bun:test";
import { waitFor } from "../testing/e2e-test-support";
import { createPreviewFlow } from "./preview-flow-fixture";

test("a top-level view delegates only an opted-in sandbox subtree until its grant ends", async () => {
  const f = await createPreviewFlow((request) => {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/.pc/frames/docs/") && !path.endsWith("/fallback")) {
      const headers = { "content-security-policy": "sandbox allow-scripts", "set-cookie": "app=test" };
      if (path.endsWith("/slow"))
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(65536));
            },
          }),
          { headers },
        );
      if (path.endsWith("/relative")) {
        const location = new URL(request.url).searchParams.get("to") ?? "../asset.css?q=1#part";
        return new Response(null, { status: 307, headers: { ...headers, location } });
      }
      if (path.endsWith("/style") || path.endsWith("/outside")) {
        const location = path.endsWith("/style") ? "/.pc/frames/docs/assets/style.css" : "/api";
        return new Response(null, { status: 307, headers: { ...headers, location } });
      }
      return new Response(path + new URL(request.url).search, { headers });
    }
    return undefined;
  });
  try {
    await waitFor(async () => (await f.server.store.getWorkspace(f.workspace.id))?.state === "ready", 5000, "ready");
    const grantId = await f.grant();
    const url = new URL(
      (await f.publicClient.previews.open(f.workspace.id, "web", { session: { mode: "top_level" }, grantId })).url,
    );
    const request = (path: string, headers = {}, method = "GET") =>
      fetch(f.baseUrl + path, {
        method,
        redirect: "manual",
        headers: { host: url.host, "x-forwarded-host": url.host, "x-forwarded-proto": "https", ...headers },
      });
    const exchange = await request(url.pathname + url.search);
    const cookie = exchange.headers.get("set-cookie")?.split(";")[0] ?? "";
    const issue = "/.pc/frames/docs";
    expect((await request(issue, { cookie, origin: "null" }, "POST")).status).toBe(401);
    expect((await request(issue, { origin: url.origin }, "POST")).status).toBe(401);
    const create = () => request(issue, { cookie, origin: url.origin }, "POST");
    const response = await create();
    expect(response.status).toBe(201);
    const { path } = (await response.json()) as { path: string };
    expect(path).toMatch(/^\/\.pc\/frames\/[\w-]{43}\/$/);
    expect(await (await create()).json()).toEqual({ path });
    const asset = `${path}assets/module.js?h=1`;
    const module = await request(asset, { origin: "null", cookie: `${cookie}; app=secret` });
    expect(await module.text()).toBe("/.pc/frames/docs/assets/module.js?h=1");
    expect(f.captured.at(-1)?.has("cookie")).toBe(false);
    expect(module.headers.get("set-cookie")).toBeNull();
    expect(module.headers.get("access-control-allow-origin")).toBe("null");
    expect(module.headers.get("access-control-allow-credentials")).toBeNull();
    expect(module.headers.get("content-security-policy")).toContain("frame-ancestors 'self'");
    expect(module.headers.get("content-security-policy")).toContain(
      "sandbox allow-scripts allow-forms allow-popups; frame-ancestors 'self'",
    );
    expect(module.headers.get("cache-control")).toBe("no-store");
    expect((await request(`${path}style`)).headers.get("location")).toBe(`${path}assets/style.css`);
    const relative = `${path}nested/relative`;
    expect((await request(relative)).headers.get("location")).toBe(`${path}asset.css?q=1#part`);
    for (const to of ["../../other/private", "//other.example/", "https://other.example/", "../%2fother"]) {
      expect((await request(`${relative}?to=${encodeURIComponent(to)}`)).headers.get("location")).toBeNull();
    }
    expect((await request(`${path}outside`)).headers.get("location")).toBeNull();
    expect((await request(`${path}fallback`)).ok).toBe(false);
    expect((await request(asset, { origin: "https://foreign.example" })).ok).toBe(false);
    expect((await request(asset, { cookie, origin: url.origin }, "POST")).ok).toBe(false);
    expect((await request(`${path}%252e%252e%252fapi`)).ok).toBe(false);
    expect((await request(asset, { "sec-fetch-dest": "serviceworker" })).ok).toBe(false);
    expect((await request("/style.css", { origin: "null" })).status).toBe(401);
    expect((await request(asset, { "sec-fetch-dest": "document" })).status).toBe(401);
    expect((await request(asset, {}, "HEAD")).status).toBe(200);
    const foreign = url.host.replace("-web.", "-other.");
    expect((await request(asset, { host: foreign, "x-forwarded-host": foreign })).status).toBe(401);
    // While the first wave is stalled, queued frame reads must not touch the store.
    const store = f.server.store;
    const lookup = store.getMachineKeyWithPrincipal.bind(store);
    const gate = Promise.withResolvers<void>();
    let pending = 0;
    const query = spyOn(store, "getMachineKeyWithPrincipal").mockImplementation(async (id) => {
      pending++;
      await gate.promise;
      return lookup(id);
    });
    const reads = Array.from({ length: 16 }, () => request(asset));
    try {
      await waitFor(async () => pending >= 8, 2000, "frame authorization");
      expect(pending).toBe(8);
    } finally {
      query.mockRestore();
      gate.resolve();
      for (const response of await Promise.all(reads)) await response.arrayBuffer();
    }
    const burst = await Promise.all(
      Array.from({ length: 40 }, async () => {
        const file = await request(asset);
        await file.arrayBuffer();
        return file.status;
      }),
    );
    expect(new Set(burst)).toEqual(new Set([200]));
    const stream = await request(`${path}slow`);
    const closed = stream.arrayBuffer().then(
      () => false,
      () => true,
    );
    await f.server.store.previewGrants.revoke(grantId, new Date());
    expect((await request(asset)).status).toBe(401);
    expect(await closed).toBe(true);
  } finally {
    await f.close();
  }
});
