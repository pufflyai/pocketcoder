import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelRelay } from "./rivet-model";

test("the Rivet model relay forwards only the completion path and reads the renewed credential", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pocketcoder-rivet-"));
  const file = join(directory, "lease");
  const received: (string | null)[] = [];
  const gateway = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      received.push(request.headers.get("authorization"));
      return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  });
  const relay = modelRelay(`${gateway.url.origin}/v1`, file);
  try {
    const call = (path: string) => fetch(relay.url.origin + path, { method: "POST", body: "{}" });
    await Bun.write(file, "first-lease\n");
    expect((await call("/v1/models")).status).toBe(404);
    expect(await (await call("/v1/chat/completions")).text()).toBe("data: [DONE]\n\n");
    await Bun.write(file, "renewed-lease\n");
    expect(await (await call("/v1/chat/completions")).text()).toBe("data: [DONE]\n\n");
    expect(received).toEqual(["Bearer first-lease", "Bearer renewed-lease"]);
    await rm(file);
    expect((await call("/v1/chat/completions")).status).toBe(503);
  } finally {
    await Promise.all([relay.stop(true), gateway.stop(true), rm(directory, { recursive: true, force: true })]);
  }
});
