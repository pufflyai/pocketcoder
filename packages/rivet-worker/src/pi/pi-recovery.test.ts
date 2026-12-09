import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { digestOf } from "@pstdio/pocketcoder-contracts";
import { SessionProducer } from "@pstdio/pocketcoder-supervisor/embedded";
import { readBackPrompt, startModelFixture } from "@pstdio/pocketcoder-testkit";
import { openSandbox } from "../sandbox/agentos-sandbox";
import { sqliteJournal } from "../storage/sqlite-journal";
import { acceptRequest } from "../testing/requests";
import { openPiRunner } from "./pi-runner";

const BEARER_FILE = "/run/pocketcoder/secrets/leases/model-gateway";
const leaseOf = (sessionId: string) => `/run/pocketcoder/secrets/leases/sessions/${sessionId}/model-gateway`;
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

type Outcome = { status: string; finalResponse: string | null; recoveryPoint?: { id: string; archiveDigest: string } };

// Stands in for the controller's recovery archives: keeps the uploaded archive and serves it back.
function archives(token: string) {
  let stored: Uint8Array | undefined;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.headers.get("authorization") !== `Bearer ${token}`) return new Response(null, { status: 401 });
      if (request.method === "GET") return new Response(stored);
      stored = new Uint8Array(await request.arrayBuffer());
      return Response.json({ archiveDigest: `sha256:${new Bun.CryptoHasher("sha256").update(stored).digest("hex")}` });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/archive`, stop: () => server.stop(true) };
}

// One worker's view of a workspace: its own agentOS VM, actor database and producer.
async function compute(
  directory: string,
  gateway: { url: string; model: string; bearerFile: string },
  mapped?: () => Promise<void> | undefined,
) {
  const workspace = await openSandbox();
  const db = await openNodeSqliteDatabase(join(directory, `${crypto.randomUUID()}.sqlite`));
  const runSql = db.run.bind(db);
  db.run = async (...args) => {
    const result = await runSql(...args);
    if (args[0].startsWith("INSERT INTO pocketcoder_conversations")) await mapped?.();
    return result;
  };
  const runner = await openPiRunner(db, workspace, gateway);
  const producer = new SessionProducer(await sqliteJournal(db), runner.run);
  async function turn(request: ReturnType<typeof acceptRequest>, extra: Record<string, unknown> = {}) {
    await producer.accept({ ...request, ...extra });
    for (const deadline = Date.now() + 20_000; Date.now() < deadline; await Bun.sleep(25)) {
      const snapshot = await producer.lookup(request.acceptance.execution);
      if (snapshot.phase === "terminal" || snapshot.phase === "canceled") return snapshot.outcome as Outcome;
    }
    throw new Error("Turn did not finish");
  }
  return {
    workspace,
    turn,
    cancel: (request: ReturnType<typeof acceptRequest>) =>
      producer.cancel(request.acceptance.execution, request.acceptance.fingerprint),
    async close() {
      await runner.close();
      await db.close();
      await workspace.dispose();
    },
  };
}

test("a completed Pi turn saves its conversation folder, and new compute installs it before Pi runs", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pc-rivet-recovery-")));
  const model = startModelFixture();
  const token = "t".repeat(40);
  const host = archives(token);
  const gateway = { url: model.url, model: "fixture", bearerFile: BEARER_FILE };
  const [workspaceId, sessionId] = [crypto.randomUUID(), crypto.randomUUID()];
  const templateDigest = digestOf("template");
  const first = await compute(directory, gateway);
  let afterMapping: (() => Promise<void>) | undefined;
  const second = await compute(directory, gateway, () => afterMapping?.());
  try {
    await first.workspace.leaseFiles.write(leaseOf(sessionId), "lease-first");
    const upload = { url: host.url, token, pointId: crypto.randomUUID(), workspaceId, generation: 1, templateDigest };
    const write = acceptRequest(
      workspaceId,
      "actor@1",
      "Write note.txt containing: orbit-42, then read it back.",
      sessionId,
    );
    const saved = await first.turn(write, { recovery: upload });
    expect(saved.status).toBe("completed");
    expect(saved.recoveryPoint?.id).toBe(upload.pointId);
    expect(saved.recoveryPoint?.archiveDigest).toMatch(/^sha256:[0-9a-f]{64}$/);

    // A wrong digest fails the turn before Pi runs and leaves no folder, so the next turn tries again.
    const newWorkspace = crypto.randomUUID();
    await second.workspace.leaseFiles.write(leaseOf(sessionId), "lease-second");
    const restore = { ...upload, archiveDigest: saved.recoveryPoint?.archiveDigest };
    const asked = () => acceptRequest(newWorkspace, "actor@2", readBackPrompt("note.txt"), sessionId);
    const refused = await second.turn(asked(), { restore: { ...restore, archiveDigest: digestOf("other") } });
    expect(refused).toMatchObject({ status: "failed", reasonCode: "restore_failed" });
    expect(await second.workspace.sandbox.exists(`/workspace/${sessionId}`)).toBe(false);

    const waiting = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    const held = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        started.resolve();
        return waiting.promise;
      },
    });
    try {
      const request = asked();
      const pending = second.turn(request, { restore: { ...restore, url: new URL("/archive", held.url).href } });
      await started.promise;
      const cancellation = second.cancel(request);
      try {
        expect(await Promise.race([cancellation, Bun.sleep(2000).then(() => null)])).toMatchObject({
          outcome: { status: "canceled" },
        });
      } finally {
        waiting.resolve(new Response(null, { status: 503 }));
        await cancellation;
        await pending;
      }
    } finally {
      await held.stop(true);
    }
    expect(await second.workspace.sandbox.exists(`/workspace/${sessionId}`)).toBe(false);

    const atCheckpoint = { role: "user", content: "The checkpoint history" };
    const afterCheckpoint = { role: "assistant", content: "A later turn without saved files" };
    const extras = { restore, priorMessages: [atCheckpoint, afterCheckpoint], restorePriorMessages: [atCheckpoint] };
    const mapped = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    afterMapping = () => {
      mapped.resolve();
      return resume.promise;
    };
    const interruptedRequest = asked();
    const interrupted = second.turn(interruptedRequest, extras);
    await mapped.promise;
    const canceled = second.cancel(interruptedRequest);
    await Bun.sleep(0);
    afterMapping = undefined;
    resume.resolve();
    expect((await canceled).outcome).toMatchObject({ status: "canceled" });
    expect((await interrupted).status).toBe("canceled");

    const restored = await second.turn(asked(), extras);
    expect(restored.finalResponse).toBe("Read back: orbit-42");
    const prompt = JSON.stringify(model.requests.at(-1)?.messages);
    expect(prompt).toContain(atCheckpoint.content);
    expect(prompt).not.toContain(afterCheckpoint.content);
    expect(text(await second.workspace.sandbox.readFile(`/workspace/${sessionId}/note.txt`))).toBe("orbit-42");

    const emptyHistorySession = crypto.randomUUID();
    await second.workspace.leaseFiles.write(leaseOf(emptyHistorySession), "lease-second");
    const noSeed = acceptRequest(newWorkspace, "actor@2", readBackPrompt("note.txt"), emptyHistorySession);
    expect((await second.turn(noSeed, { restore, priorMessages: [afterCheckpoint] })).finalResponse).toBe(
      "Read back: orbit-42",
    );
    expect(JSON.stringify(model.requests.at(-1)?.messages)).not.toContain(afterCheckpoint.content);
  } finally {
    await first.close();
    await second.close();
    host.stop();
    await model.stop();
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);
