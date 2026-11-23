import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FilesystemInputStorage } from "../filesystem/filesystem-inputs";
import { E2bDriver } from "./e2b";

test("E2B refuses to stop a foreign workspace and distinguishes a provider error from a missing sandbox", async () => {
  const root = await mkdtemp(join(tmpdir(), "pocketcoder-e2b-"));
  let namespace = "other-controller";
  let status = 200;
  let deletes = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (request.method === "DELETE") {
        deletes++;
        return new Response(null, { status: 204 });
      }
      if (status !== 200) return Response.json({ code: status, message: "Test provider status" }, { status });
      return Response.json({
        sandboxID: "example",
        templateID: "template",
        metadata: { "pocketcoder-installation": namespace, "pocketcoder-workspace-id": "workspace" },
        state: "paused",
      });
    },
  });
  try {
    const driver = new E2bDriver({
      apiKey: "test-controller-key",
      apiUrl: server.url.origin,
      namespace: "controller",
      template: "template",
      inputs: {
        root: join(root, "projections"),
        storage: new FilesystemInputStorage(join(root, "canonical"), []),
        capacity: { bytes: 1024, files: 16 },
        privateRoots: [join(root, "canonical")],
        probeImage: `example.invalid/probe@sha256:${"0".repeat(64)}`,
      },
    });
    const ref = { kind: "e2b", id: "example", workspaceId: "workspace" };
    await expect(driver.stop(ref)).rejects.toThrow("another workspace");
    expect(deletes).toBe(0);
    namespace = "controller";
    expect(await driver.inspectState(ref)).toMatchObject({ exists: true, running: false });
    await driver.stop(ref);
    expect(deletes).toBe(1);
    status = 404;
    expect(await driver.inspectState(ref)).toMatchObject({ exists: false });
    status = 400;
    await expect(driver.inspectState(ref)).rejects.toThrow("Test provider status");
  } finally {
    await server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});
