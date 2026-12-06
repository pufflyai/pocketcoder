// PC-223: a managed workspace runs as an actor on a real Rivet Engine. The controller, the
// Engine and the worker are real; the actor's echo runner stands in for agentOS and Pi.
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { WorkspaceResourceSchema } from "@pstdio/pocketcoder-contracts";
import { dockerAvailable, startRivetEngine, startRivetWorker } from "@pstdio/pocketcoder-drivers/testing";
import { PocketCoderClient } from "@pstdio/pocketcoder-sdk";
import { loadConfig } from "../config/config";
import { startPocketCoderServer } from "../lifecycle/lifecycle";
import { waitFor } from "./e2e-test-support";

function freePort() {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = Number(server.port);
  server.stop(true);
  return port;
}

async function ownerToken(directory: string) {
  const owner = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      resolve(import.meta.dir, "../../../cli/src/index.ts"),
      "superuser",
      "create",
      "--dir",
      directory,
      "--automation",
      "--expires",
      new Date(Date.now() + 3600000).toISOString(),
      "--json",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [out, err, code] = await Promise.all([
    new Response(owner.stdout).text(),
    new Response(owner.stderr).text(),
    owner.exited,
  ]);
  if (code) throw new Error(`Owner key creation failed: ${err}`);
  return (JSON.parse(out) as { token: string }).token;
}

test.skipIf(!dockerAvailable)(
  "a managed workspace on a Rivet Engine reaches ready and completes one echo turn",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pc-rivet-workspace-")));
    const engine = await startRivetEngine();
    const logs: string[] = [];
    let worker: Awaited<ReturnType<typeof startRivetWorker>> | undefined;
    let server: Awaited<ReturnType<typeof startPocketCoderServer>> | undefined;
    let workspaceId: string | undefined;
    let client: PocketCoderClient | undefined;
    try {
      worker = await startRivetWorker(engine);
      const tokenFile = join(root, "rivet-client-token");
      await writeFile(tokenFile, await engine.clientToken(), { mode: 0o600 });
      const port = freePort();
      const agentPort = freePort();
      const directory = join(root, "data");
      server = await startPocketCoderServer(
        loadConfig({
          POCKETCODER_DIR: directory,
          POCKETCODER_HTTP: `127.0.0.1:${port}`,
          POCKETCODER_AGENT_HTTP: `127.0.0.1:${agentPort}`,
          POCKETCODER_WORKSPACE_SERVER_URL: `http://127.0.0.1:${agentPort}`,
          POCKETCODER_WORKLOAD_LIMITS: JSON.stringify(worker.template.spec.limits),
          POCKETCODER_DRIVER: "rivet",
          POCKETCODER_RIVET_ENDPOINT: engine.endpoint,
          POCKETCODER_RIVET_NAMESPACE: engine.namespace,
          POCKETCODER_RIVET_POOL: engine.pool,
          POCKETCODER_RIVET_TOKEN_FILE: tokenFile,
        }),
        { log: (line) => logs.push(line) },
      );
      const baseUrl = `http://127.0.0.1:${port}`;
      const token = await ownerToken(directory);
      client = new PocketCoderClient({ baseUrl, apiKey: token });
      const published = await fetch(`${baseUrl}/v1/templates`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ manifest: worker.template }),
      });
      expect(published.status, await published.clone().text()).toBeLessThan(300);
      const created = await fetch(`${baseUrl}/v1/workspaces`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "idempotency-key": randomUUID(),
        },
        body: JSON.stringify({ external_id: randomUUID(), template: { name: worker.template.metadata.name } }),
      });
      expect(created.status, await created.clone().text()).toBe(201);
      const id = WorkspaceResourceSchema.parse(await created.json()).id;
      workspaceId = id;
      const sdk = client;
      await waitFor(
        async () => {
          const current = await sdk.workspaces.get(id);
          if (current.state === "failed") throw new Error(`Workspace failed: ${JSON.stringify(current.failure)}`);
          return current.state === "ready";
        },
        60_000,
        "Rivet workspace ready",
      );

      const request = { requestId: randomUUID(), conversationId: randomUUID(), message: "hello rivet", files: [] };
      await sdk.workspaceRequests.submit(id, request);
      const receipt = await waitFor(
        async () => {
          const current = await sdk.workspaceRequests.get(id, request.requestId, request.conversationId);
          return current.finalizedAt ? current : null;
        },
        30_000,
        "echo turn",
      );
      expect(receipt.phase).toBe("terminal");
      const history = await sdk.conversations.read(id, request.conversationId);
      expect(
        history.items.some(
          (message) =>
            message.role === "assistant" &&
            message.parts?.some((part) => part.type === "text" && part.text === "echo: hello rivet"),
        ),
      ).toBe(true);
    } catch (error) {
      console.error(
        logs
          .filter((line) => !line.includes("request.completed"))
          .slice(-40)
          .join("\n"),
      );
      throw error;
    } finally {
      if (workspaceId && client) await client.workspaces.cancel(workspaceId).catch(() => {});
      await server?.stop();
      await worker?.close();
      await engine.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  180_000,
);
