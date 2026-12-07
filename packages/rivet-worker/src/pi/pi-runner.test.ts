import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { SessionProducer } from "@pstdio/pocketcoder-supervisor/embedded";
import { RECALL_PROMPT, startModelFixture } from "@pstdio/pocketcoder-testkit";
import { openSandbox } from "../sandbox/agentos-sandbox";
import { sqliteJournal } from "../storage/sqlite-journal";
import { acceptRequest } from "../testing/requests";
import { openPiRunner } from "./pi-runner";

const BEARER_FILE = "/run/pocketcoder/secrets/leases/model-gateway";
const leaseOf = (sessionId: string) => `/run/pocketcoder/secrets/leases/sessions/${sessionId}/model-gateway`;

type Outcome = { status: string; finalResponse: string | null };

async function settled(producer: SessionProducer, request: ReturnType<typeof acceptRequest>) {
  for (const deadline = Date.now() + 20_000; Date.now() < deadline; await Bun.sleep(25)) {
    const snapshot = await producer.lookup(request.acceptance.execution);
    if (snapshot.phase === "terminal" || snapshot.phase === "canceled")
      return { ...snapshot, outcome: snapshot.outcome as Outcome };
  }
  throw new Error("Turn did not finish");
}

test("Pi edits and reads a file in the workspace sandbox and keeps each conversation's history", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pc-rivet-pi-"));
  const model = startModelFixture();
  const workspace = await openSandbox();
  const gateway = { url: model.url, model: "fixture", bearerFile: BEARER_FILE };
  const workspaceId = crypto.randomUUID();
  const [first, sibling] = [crypto.randomUUID(), crypto.randomUUID()];
  const turn = (conversation: string, message: string) => acceptRequest(workspaceId, "actor@1", message, conversation);
  try {
    let db = await openNodeSqliteDatabase(join(directory, "actor.sqlite"));
    let runner = await openPiRunner(db, workspace, gateway);
    let producer = new SessionProducer(await sqliteJournal(db), runner.run);
    await workspace.leaseFiles.write(leaseOf(first), "lease-first");
    await workspace.leaseFiles.write(leaseOf(sibling), "lease-sibling");

    const write = turn(first, "Write note.txt containing: orbit-42, then read it back.");
    await producer.accept(write);
    const done = await settled(producer, write);
    expect(done.outcome.status, JSON.stringify(done)).toBe("completed");
    expect(done.outcome.finalResponse).toContain("Read back: orbit-42");
    const tools = done.messages?.flatMap((message) => message.parts ?? []).filter((part) => part.type === "tool");
    expect(tools?.map((part) => [part.name, part.status])).toEqual([
      ["write", "completed"],
      ["read", "completed"],
    ]);
    expect(new TextDecoder().decode(await workspace.sandbox.readFile(`/workspace/${first}/note.txt`))).toBe("orbit-42");
    expect(new Set(model.requests.map((request) => request.authorization))).toEqual(new Set(["Bearer lease-first"]));

    const recall = turn(first, RECALL_PROMPT);
    await producer.accept(recall);
    expect((await settled(producer, recall)).outcome.finalResponse).toBe(
      "You asked me to write note.txt containing: orbit-42",
    );
    const other = turn(sibling, RECALL_PROMPT);
    await producer.accept(other);
    expect((await settled(producer, other)).outcome.finalResponse).toBe("No earlier context.");

    // A restarted actor opens the same database: the journal and Pi's history are still there.
    await runner.close();
    await db.close();
    db = await openNodeSqliteDatabase(join(directory, "actor.sqlite"));
    runner = await openPiRunner(db, workspace, gateway);
    producer = new SessionProducer(await sqliteJournal(db), runner.run);
    expect((await settled(producer, write)).outcome.finalResponse).toContain("orbit-42");
    const again = turn(first, RECALL_PROMPT);
    await producer.accept(again);
    expect((await settled(producer, again)).outcome.finalResponse).toBe(
      "You asked me to write note.txt containing: orbit-42",
    );

    // Without its lease the session cannot reach the model.
    workspace.leaseFiles.remove(leaseOf(first));
    await workspace.leaseFiles.close();
    const revoked = turn(first, RECALL_PROMPT);
    await producer.accept(revoked);
    expect((await settled(producer, revoked)).outcome.status).toBe("failed");
    await runner.close();
    await db.close();
  } finally {
    await workspace.dispose();
    await model.stop();
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);

test("a canceled first turn leaves a replacement conversation eligible for history", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pc-rivet-pi-seed-"));
  const model = startModelFixture();
  const workspace = await openSandbox();
  const db = await openNodeSqliteDatabase(join(directory, "actor.sqlite"));
  const runner = await openPiRunner(db, workspace, { url: model.url, model: "fixture", bearerFile: BEARER_FILE });
  const workspaceId = crypto.randomUUID();
  const conversationId = crypto.randomUUID();
  const priorMessages = [{ role: "assistant" as const, content: "The previous answer was observatory-42." }];
  const turn = (signal: AbortSignal) => {
    const request = acceptRequest(workspaceId, "actor@1", "Continue the earlier conversation.", conversationId);
    return { acceptance: request.acceptance, identity: request.conversationIdentity, priorMessages, signal, emit() {} };
  };
  try {
    await workspace.leaseFiles.write(leaseOf(conversationId), "seed-lease");
    await expect(runner.run(turn(AbortSignal.abort(new Error("Canceled before submit"))))).rejects.toThrow(
      "Canceled before submit",
    );
    expect(model.requests).toHaveLength(0);
    await runner.run(turn(new AbortController().signal));
    expect(JSON.stringify(model.requests)).toContain("observatory-42");
    await runner.run(turn(new AbortController().signal));
    expect(
      model.requests.at(-1)?.messages.filter(({ content }) => String(content).includes("Previous conversation:")),
    ).toHaveLength(1);
  } finally {
    await runner.close();
    await db.close();
    await workspace.dispose();
    await model.stop();
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);
