// PC-223: a managed workspace runs as an actor on a real Rivet Engine. The controller, the
// Engine and the worker are real; the actor's echo runner stands in for agentOS and Pi.
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isTerminal, parseWorkloadTemplate, WorkspaceResourceSchema } from "@pstdio/pocketcoder-contracts";
import { dockerAvailable, startRivetEngine, startRivetWorker } from "@pstdio/pocketcoder-drivers/testing";
import { PocketCoderClient } from "@pstdio/pocketcoder-sdk";
import { loadConfig } from "../config/config";
import { startPocketCoderServer } from "../lifecycle/lifecycle";
import { waitFor } from "./e2e-test-support";

const candidateImage = process.env.POCKETCODER_RIVET_CONFORMANCE_IMAGE;
const skipWithoutDocker = !dockerAvailable && !candidateImage;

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

// A controller on a real Engine and worker, with an owner key that publishes templates and creates workspaces.
async function rivetController(
  workloadEnvironment?: (
    root: string,
    agentPort: number,
    worker: Awaited<ReturnType<typeof startRivetWorker>>,
  ) => Record<string, string>,
) {
  if (!dockerAvailable) throw new Error("Docker is required to qualify the packaged Rivet worker");
  const root = await realpath(await mkdtemp(join(tmpdir(), "pc-rivet-workspace-")));
  const engine = await startRivetEngine();
  const logs: string[] = [];
  const worker = await startRivetWorker(engine, { image: candidateImage }).catch(async (error) => {
    await engine.close();
    await rm(root, { recursive: true, force: true });
    throw error;
  });
  const tokenFile = join(root, "rivet-client-token");
  await writeFile(tokenFile, await engine.clientToken(), { mode: 0o600 });
  const port = freePort();
  const agentPort = freePort();
  const directory = join(root, "data");
  const server = await startPocketCoderServer(
    loadConfig({
      POCKETCODER_DIR: directory,
      POCKETCODER_HTTP: `127.0.0.1:${port}`,
      POCKETCODER_AGENT_HTTP: `${workloadEnvironment ? "0.0.0.0" : "127.0.0.1"}:${agentPort}`,
      POCKETCODER_WORKSPACE_SERVER_URL: `http://127.0.0.1:${agentPort}`,
      POCKETCODER_WORKLOAD_LIMITS: JSON.stringify(worker.template.spec.limits),
      POCKETCODER_RIVET_ENDPOINT: engine.endpoint,
      POCKETCODER_RIVET_NAMESPACE: engine.namespace,
      POCKETCODER_RIVET_POOL: engine.pool,
      POCKETCODER_RIVET_TOKEN_FILE: tokenFile,
      ...workloadEnvironment?.(root, agentPort, worker),
    }),
    { log: (line) => logs.push(line) },
  );
  const baseUrl = `http://127.0.0.1:${port}`;
  const token = await ownerToken(directory);
  const sdk = new PocketCoderClient({ baseUrl, apiKey: token });
  const workspaces: string[] = [];
  return {
    sdk,
    worker,
    // Publishes the template and creates one workspace from it.
    async launch(template: { kind: string; metadata: { name: string } }) {
      const published = await fetch(`${baseUrl}/v1/templates`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ manifest: template }),
      });
      expect(published.status, await published.clone().text()).toBeLessThan(300);
      const created = await fetch(`${baseUrl}/v1/workspaces`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "idempotency-key": randomUUID(),
        },
        body: JSON.stringify({ external_id: randomUUID(), template: { name: template.metadata.name } }),
      });
      expect(created.status, await created.clone().text()).toBe(201);
      const id = WorkspaceResourceSchema.parse(await created.json()).id;
      workspaces.push(id);
      return id;
    },
    logs: () =>
      logs
        .filter((line) => !line.includes("request.completed"))
        .slice(-40)
        .join("\n"),
    async close() {
      try {
        await Promise.all(
          workspaces.map(async (id) => {
            await sdk.workspaces.cancel(id);
            await waitFor(async () => isTerminal((await sdk.workspaces.get(id)).state), 60_000, `stop ${id}`);
          }),
        );
      } finally {
        await server.stop();
        await worker.close();
        await engine.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  };
}

test.skipIf(skipWithoutDocker)(
  "a managed workspace on a Rivet Engine reaches ready and completes one echo turn",
  async () => {
    const rivet = await rivetController();
    try {
      const { sdk } = rivet;
      if (candidateImage) {
        const inspected = Bun.spawnSync(["docker", "image", "inspect", "--format", "{{.Id}}", candidateImage]);
        expect(inspected.exitCode).toBe(0);
        expect(rivet.worker.template.spec.image).toEndWith(`@${inspected.stdout.toString().trim()}`);
      }
      const id = await rivet.launch({ ...rivet.worker.template, kind: "agent" });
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
      console.error(rivet.logs());
      throw error;
    } finally {
      await rivet.close();
    }
  },
  180_000,
);

// The worker reports the failed install as a setup step, so the workspace fails with that cause at
// once instead of waiting until the controller finds it lost.
test.skipIf(skipWithoutDocker)(
  "a Rivet workspace whose pinned package cannot be installed fails with a setup cause",
  async () => {
    const rivet = await rivetController();
    try {
      const template = { ...structuredClone(rivet.worker.template), kind: "agent" };
      template.metadata.name = "rivet-echo-package";
      Object.assign(template.spec, {
        packages: {
          cli: {
            name: "stand-in-cli",
            version: "1.0.0",
            url: "http://127.0.0.1:1/stand-in-cli.aospkg",
            digest: `sha256:${"c".repeat(64)}`,
            commands: ["stand-in"],
            env: {},
          },
        },
      });
      const id = await rivet.launch(template);
      const failed = await waitFor(
        async () => {
          const current = await rivet.sdk.workspaces.get(id);
          return current.state === "failed" ? current : null;
        },
        60_000,
        "Rivet workspace failed",
      );
      expect(failed.failure?.reason_code).toBe("setup_failed");
    } catch (error) {
      console.error(rivet.logs());
      throw error;
    } finally {
      await rivet.close();
    }
  },
  180_000,
);

// Use the same prebuilt v1 workload that a self-hosted E2B client would publish.
const workloadPath = process.env.POCKETCODER_TEST_E2B_WORKLOAD;
test.skipIf(!dockerAvailable || !workloadPath)(
  "one controller keeps a Rivet agent and an E2B workload ready at the same time",
  async () => {
    const workload = parseWorkloadTemplate(await Bun.file(workloadPath ?? "").json()).manifest;
    expect(workload.kind).toBe("workload");
    const host = Bun.env.POCKETCODER_E2B_HOST_IP;
    if (!host) throw new Error("Set POCKETCODER_E2B_HOST_IP to a host address the sandbox can reach.");
    const rivet = await rivetController((root, agentPort, worker) => {
      const limits = Object.fromEntries(
        Object.entries(workload.spec.limits).map(([name, value]) => [
          name,
          Math.max(value, worker.template.spec.limits[name as keyof typeof workload.spec.limits] ?? value),
        ]),
      );
      const capacity = { bytes: 64 * 1024 ** 2, files: 100 };
      return {
        POCKETCODER_WORKLOAD_LIMITS: JSON.stringify({ ...worker.template.spec.limits, ...limits }),
        POCKETCODER_E2B_API_URL: Bun.env.POCKETCODER_E2B_API_URL ?? "",
        POCKETCODER_E2B_SANDBOX_URL: Bun.env.POCKETCODER_E2B_SANDBOX_URL ?? "",
        POCKETCODER_E2B_API_KEY_FILE: Bun.env.POCKETCODER_E2B_API_KEY_FILE ?? "",
        POCKETCODER_E2B_NAMESPACE: `test-${randomUUID()}`,
        POCKETCODER_WORKSPACE_SERVER_URL: `http://${host}:${agentPort}`,
        ...(Bun.env.POCKETCODER_EGRESS_IMAGE ? { POCKETCODER_EGRESS_IMAGE: Bun.env.POCKETCODER_EGRESS_IMAGE } : {}),
        POCKETCODER_STORAGE_BACKEND: "filesystem",
        POCKETCODER_WORKSPACE_DATA_DIR: join(root, "workspaces"),
        POCKETCODER_CHECKPOINT_DIR: join(root, "checkpoints"),
        POCKETCODER_INPUT_STORAGE: JSON.stringify({
          root: join(root, "inputs"),
          projection: {
            root: join(root, "projection"),
            probeImage: "oven/bun@sha256:9114c058aeae42162ee16dd5084b95fe9473970bb6bcb5b232ab1630f0546895",
            capacity,
          },
          limits: {
            fileBytes: capacity.bytes,
            stagedBytes: capacity.bytes,
            files: capacity.files,
            transfers: 2,
            transferMs: 30_000,
            retentionMs: 60_000,
          },
          principal: capacity,
          instance: capacity,
          headroom: capacity,
        }),
      };
    });
    try {
      const ready = async (id: string, label: string) =>
        waitFor(
          async () => {
            const workspace = await rivet.sdk.workspaces.get(id);
            if (workspace.state === "failed") throw new Error(JSON.stringify(workspace.failure));
            return workspace.state === "ready" ? workspace : undefined;
          },
          120_000,
          `${label} ${id}`,
        );
      const [agent, vm] = await Promise.all([
        rivet.launch({ ...rivet.worker.template, kind: "agent" }).then((id) => ready(id, "Rivet agent")),
        rivet.launch(workload).then((id) => ready(id, "E2B workload")),
      ]);
      expect(agent.provider_kind).toBe("rivet");
      expect(vm.provider_kind).toBe("e2b");
      const request = { requestId: randomUUID(), conversationId: randomUUID(), message: "hello rivet", files: [] };
      await rivet.sdk.workspaceRequests.submit(agent.id, request);
      const receipt = await waitFor(
        async () => {
          const current = await rivet.sdk.workspaceRequests.get(agent.id, request.requestId, request.conversationId);
          return current.finalizedAt ? current : null;
        },
        30_000,
        "Rivet turn while the E2B workload is ready",
      );
      expect(receipt.phase).toBe("terminal");
      expect((await rivet.sdk.workspaces.get(vm.id)).state).toBe("ready");
    } catch (error) {
      console.error(rivet.logs());
      throw error;
    } finally {
      await rivet.close();
    }
  },
  240_000,
);
