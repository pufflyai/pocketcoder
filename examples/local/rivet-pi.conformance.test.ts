// PC-223: managed sessions run Pi in a Rivet actor's agentOS sandbox. The controller, the Engine, the
// worker, the lease issuer and gateway are real; only the model is a deterministic fixture.
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dockerAvailable, startRivetEngine, startRivetWorker } from "@pstdio/pocketcoder-drivers/testing";
import { type managed, PocketCoderClient } from "@pstdio/pocketcoder-sdk";
import { loadConfig } from "@pstdio/pocketcoder-server/config";
import { startPocketCoderServer } from "@pstdio/pocketcoder-server/lifecycle";
import { RECALL_PROMPT, readBackPrompt, runPrompt, startModelFixture } from "@pstdio/pocketcoder-testkit";
import { ManagedRuntimeConsumer } from "../clients/managed-runtime/consumer";
import { startLeaseGateway } from "./lease-gateway";

const POLICY = "model-gateway";
const WRITE = "Write note.txt containing: orbit-42, then read it back.";
const RECALLED = "You asked me to write note.txt containing: orbit-42";
const REPORT_PROMPT = "Show the review form and return a report.";
const REPORT = "company,total\nÅngström,42\n";
const UI = { version: "1.0", createSurface: { surfaceId: "review" } };

function freePort() {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = Number(server.port);
  server.stop(true);
  return port;
}

async function waitFor<T>(probe: () => Promise<T | null | undefined | false>, ms: number, label: string) {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await Bun.sleep(100)) {
    const value = await probe();
    if (value) return value;
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test.skipIf(!dockerAvailable)(
  "a managed Pi turn edits and reads a file in the actor's sandbox, and its history and files survive a worker restart",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pc-rivet-pi-")));
    const upstreamBearer = randomUUID();
    const model = startModelFixture((messages) => {
      const current = messages.findLastIndex((message) => message.role === "user");
      if (!JSON.stringify(messages[current]?.content)?.includes(REPORT_PROMPT)) return;
      const toolCount = messages.slice(current + 1).filter((message) => message.role === "tool").length;
      if (toolCount === 0) return { tool: "send_a2ui", args: { message: UI } };
      if (toolCount === 1) return { tool: "write", args: { path: "report.csv", content: REPORT } };
      if (toolCount === 2) return { tool: "publish_file", args: { path: "report.csv", mediaType: "text/csv" } };
      return { content: "Report published." };
    });
    const lease = await startLeaseGateway({ upstreamUrl: `http://127.0.0.1:${model.port}`, upstreamBearer });
    const engine = await startRivetEngine();
    const logs: string[] = [];
    let worker: Awaited<ReturnType<typeof startRivetWorker>> | undefined;
    let server: Awaited<ReturnType<typeof startPocketCoderServer>> | undefined;
    try {
      worker = await startRivetWorker(engine);
      const template = {
        ...worker.piTemplate({ url: `${lease.url}/v1`, model: "fixture", policyRef: POLICY }),
        kind: "agent" as const,
      };
      template.spec.operations.message.outputRoots.push("/workspace");
      template.spec.operations.message.requiredCapabilities.push("explicit-publication", "immutable-inputs");
      await mkdir(join(root, "templates"));
      await writeFile(join(root, "templates/rivet-pi-sandbox.json"), JSON.stringify(template));
      // Only the controller reads the issuer token and the Rivet client token.
      const issuerToken = join(root, "issuer.token");
      await writeFile(issuerToken, lease.config.authorization.replace(/^Bearer /, ""), { mode: 0o600 });
      const rivetToken = join(root, "rivet.token");
      await writeFile(rivetToken, await engine.clientToken(), { mode: 0o600 });
      const issuerCa = join(root, "issuer-ca.pem");
      await writeFile(issuerCa, lease.ca);
      const keyFile = join(root, "consumer.token");
      // Two sessions of one owner share one workspace, so siblings run in the same sandbox.
      const principals = {
        principals: [
          {
            name: "consumer",
            scopes: ["sessions:read", "sessions:write"],
            templates: [template.metadata.name],
            key: { target: { kind: "file", path: keyFile } },
            issuers: {
              [POLICY]: { url: lease.config.url, tokenFile: issuerToken, policy: lease.config.policy, revoke: false },
            },
            profiles: {
              chat: {
                template: template.metadata.name,
                issuer: POLICY,
                placement: "shared",
                limits: { workspacesPerOwner: 1, sessionsPerWorkspace: 2 },
              },
            },
          },
        ],
      };
      await writeFile(join(root, "principals.json"), JSON.stringify(principals));
      const port = freePort();
      const agentPort = freePort();
      server = await startPocketCoderServer(
        loadConfig({
          POCKETCODER_DIR: join(root, "data"),
          POCKETCODER_HTTP: `127.0.0.1:${port}`,
          POCKETCODER_AGENT_HTTP: `127.0.0.1:${agentPort}`,
          POCKETCODER_WORKSPACE_SERVER_URL: `http://127.0.0.1:${agentPort}`,
          POCKETCODER_WORKLOAD_LIMITS: JSON.stringify(template.spec.limits),
          POCKETCODER_TEMPLATE_DIR: join(root, "templates"),
          POCKETCODER_PRINCIPALS_FILE: join(root, "principals.json"),
          POCKETCODER_ISSUER_CA_FILE: issuerCa,
          POCKETCODER_INPUT_STORAGE: JSON.stringify({
            root: join(root, "inputs"),
            limits: {
              fileBytes: 1048576,
              stagedBytes: 8388608,
              files: 16,
              transfers: 2,
              transferMs: 30000,
              retentionMs: 600000,
            },
            principal: { bytes: 8388608, files: 16 },
            instance: { bytes: 8388608, files: 16 },
            headroom: { bytes: 1, files: 1 },
          }),
          POCKETCODER_RIVET_ENDPOINT: engine.endpoint,
          POCKETCODER_RIVET_NAMESPACE: engine.namespace,
          POCKETCODER_RIVET_POOL: engine.pool,
          POCKETCODER_RIVET_TOKEN_FILE: rivetToken,
        }),
        { log: (line) => logs.push(line) },
      );
      const api = new PocketCoderClient({
        baseUrl: `http://127.0.0.1:${port}`,
        apiKey: (await Bun.file(keyFile).text()).trim(),
      });
      const consumer = new ManagedRuntimeConsumer(api, { canUse: () => true });
      async function completed(sessionId: string, message: string, label: string, attachments: string[] = []) {
        const { requestId } = await api.requests.submit(sessionId, { requestId: randomUUID(), message, attachments });
        const done = await waitFor(
          async () => {
            const current = await api.requests.get(sessionId, requestId);
            return current.state === "terminal" && current.collection.state === "settled" && current;
          },
          120_000,
          label,
        );
        expect(done.outcome, `${label}: ${JSON.stringify(done)}`).toBe("completed");
        return done as managed.Request;
      }

      const a = await consumer.startSession("chat", "alice", randomUUID(), "team-1");
      const inputId = randomUUID();
      const upload = {
        inputId,
        name: "reference.txt",
        mediaType: "text/plain",
        bytes: new TextEncoder().encode("rivet-input-42"),
      };
      expect(await api.sessions.upload(a.sessionId, upload)).toMatchObject({ state: "ready" });
      expect(await api.sessions.upload(a.sessionId, upload)).toMatchObject({ state: "ready" });
      const readInput = runPrompt(`cat "$POCKETCODER_INPUT_DIR/${inputId}"`);
      expect((await completed(a.sessionId, readInput, "read the upload", [inputId])).finalResponse).toBe(
        "Ran: rivet-input-42",
      );
      const checkReadOnly = runPrompt(
        `if echo wrong > "$POCKETCODER_INPUT_DIR/${inputId}"; then echo writable; else echo read-only; fi`,
      );
      expect((await completed(a.sessionId, checkReadOnly, "read-only mount")).finalResponse).toContain("read-only");
      expect((await completed(a.sessionId, WRITE, "write turn")).finalResponse).toBe("Read back: orbit-42");
      const records = JSON.stringify((await api.sessions.snapshot(a.sessionId)).records);
      expect(records).toContain('"name":"write"');
      expect(records).toContain('"name":"read"');
      expect((await completed(a.sessionId, RECALL_PROMPT, "second turn")).finalResponse).toBe(RECALLED);

      const b = await consumer.startSession("chat", "alice", randomUUID(), "team-1");
      expect((await completed(b.sessionId, RECALL_PROMPT, "sibling turn")).finalResponse).toBe("No earlier context.");
      // The sibling joined A's actor instead of draining it: A is still placed, on its first generation.
      expect((await api.sessions.get(a.sessionId)).state).toBe("ready");
      expect(new Set(lease.leases().map((row) => row.generation))).toEqual(new Set([1]));

      // Pi called the model only with the sessions' expiring leases; the gateway alone holds the upstream key.
      const leased = new Set(lease.leases().map((row) => row.sessionId));
      expect(leased).toEqual(new Set([a.sessionId, b.sessionId]));
      expect(new Set(model.requests.map((request) => request.authorization))).toEqual(
        new Set([`Bearer ${upstreamBearer}`]),
      );

      // A crashed worker loses the workspace; the session's history and saved files reach its next compute.
      await worker.restart();
      expect((await completed(a.sessionId, RECALL_PROMPT, "turn after worker restart")).finalResponse).toBe(RECALLED);
      expect((await completed(a.sessionId, readBackPrompt("note.txt"), "files after restart")).finalResponse).toBe(
        "Read back: orbit-42",
      );
      expect((await completed(a.sessionId, readInput, "attachment after restart")).finalResponse).toBe(
        "Ran: rivet-input-42",
      );
      const beforeReport = await api.sessions.conversation(a.sessionId);
      const updates = api.sessions.a2ui(a.sessionId, {
        after: beforeReport.cursor,
        signal: AbortSignal.timeout(30000),
      });
      const uiEvent = updates.next();
      const report = await completed(a.sessionId, REPORT_PROMPT, "publish a report");
      const ui = await uiEvent;
      await updates.return(undefined);
      expect(ui.value?.messages).toMatchObject([
        { requestId: report.requestId, parts: [{ type: "a2ui", message: UI }] },
      ]);
      const history = await api.sessions.conversation(a.sessionId);
      expect(history.messages.find((message) => message.messageId === ui.value?.messages[0]?.messageId)?.parts).toEqual(
        [{ type: "a2ui", message: UI }],
      );
      const exportFile = report.collection.objects[0];
      expect(exportFile).toMatchObject({ name: "report.csv", availability: "published" });
      if (!exportFile) throw new Error("Missing retained report");
      await api.sessions.close(a.sessionId);
      expect(new TextDecoder().decode(await api.files.content(a.sessionId, exportFile.exportId))).toBe(REPORT);
      await waitFor(
        async () => {
          const receipt = await api.sessions.purge(a.sessionId);
          return receipt.state === "completed" && receipt;
        },
        90000,
        "purge retained files",
      );
      expect(await readdir(join(root, "inputs"), { recursive: true })).toEqual([]);
      await expect(api.files.content(a.sessionId, exportFile.exportId)).rejects.toMatchObject({ status: 404 });
    } catch (error) {
      console.error(
        logs
          .filter((line) => !line.includes("request.completed"))
          .slice(-60)
          .join("\n"),
      );
      throw error;
    } finally {
      await server?.stop();
      await worker?.close();
      await engine.close();
      await lease.close();
      await model.stop();
      await rm(root, { recursive: true, force: true });
    }
  },
  300_000,
);
