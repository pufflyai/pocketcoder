import { expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { SessionProducer } from "@pstdio/pocketcoder-supervisor/embedded";
import { RECALL_PROMPT, readBackPrompt, runPrompt, startModelFixture } from "@pstdio/pocketcoder-testkit";
import { openSandbox } from "../sandbox/agentos-sandbox";
import { sqliteJournal } from "../storage/sqlite-journal";
import { acceptRequest } from "../testing/requests";
import { startTargetServer } from "../testing/target-server";
import { modelGatewayOf } from "./model-gateway";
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
  const instructions = "Use the template's finance tools to find the company before proposing a change.";
  const gateway = modelGatewayOf({
    PI_GATEWAY_URL: model.url,
    PI_GATEWAY_MODEL: "fixture",
    PI_GATEWAY_BEARER_FILE: BEARER_FILE,
    PI_AGENT_INSTRUCTIONS: instructions,
  });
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
    const system = model.requests[0]?.messages.filter((message) => ["system", "developer"].includes(message.role));
    expect(JSON.stringify(system)).toContain(instructions);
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

test("an attached turn works in the target workspace and the session keeps its history", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pc-rivet-pi-"));
  const root = await realpath(await mkdtemp(join(tmpdir(), "pc-target-")));
  const target = startTargetServer(root);
  const model = startModelFixture();
  const workspace = await openSandbox();
  const session = crypto.randomUUID();
  const turn = (message: string) => acceptRequest(crypto.randomUUID(), "actor@1", message, session);
  const db = await openNodeSqliteDatabase(join(directory, "actor.sqlite"));
  const runner = await openPiRunner(db, workspace, { url: model.url, model: "fixture", bearerFile: BEARER_FILE });
  const producer = new SessionProducer(await sqliteJournal(db), runner.run);
  const answer = async (message: string, attached = true) => {
    const request = { ...turn(message), ...(attached ? { target: target.grant } : {}) };
    await producer.accept(request);
    return (await settled(producer, request)).outcome;
  };
  try {
    await workspace.leaseFiles.write(leaseOf(session), "lease");
    // Read, edit and run all happen in the target's checkout, not in this worker's VM.
    expect((await answer("Write note.txt containing: orbit-77, then read it back.")).finalResponse).toBe(
      "Read back: orbit-77",
    );
    expect(await readFile(join(root, "note.txt"), "utf8")).toBe("orbit-77");
    expect(await workspace.sandbox.exists(`/workspace/${session}/note.txt`)).toBe(false);
    expect((await answer(runPrompt("cat note.txt; echo; pwd"))).finalResponse).toBe(`Ran: orbit-77\n${root}\n`);

    // A turn without a target works in the worker again and keeps the attached turns' history.
    expect((await answer(readBackPrompt("note.txt"), false)).finalResponse).toContain("Read back:");
    expect((await answer(readBackPrompt("note.txt"), false)).finalResponse).not.toContain("orbit-77");
    expect((await answer(RECALL_PROMPT, false)).finalResponse).toBe(
      "You asked me to write note.txt containing: orbit-77",
    );

    // When the lease ends, the agent sees why its tool failed.
    target.end();
    expect((await answer(readBackPrompt("note.txt"))).finalResponse).toContain("target.lease_ended");
  } finally {
    await runner.close();
    await db.close();
    await workspace.dispose();
    await model.stop();
    target.stop();
    await rm(directory, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

// A template package's CLI finds its API and its own session's token through the shell environment.
test("the agent's shell gets the template's environment with each session's own lease paths", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pc-rivet-pi-"));
  const model = startModelFixture();
  const workspace = await openSandbox();
  const shellEnv = {
    STAND_IN_API_URL: "https://api.example.com",
    STAND_IN_TOKEN_FILE: "/run/pocketcoder/secrets/leases/cli",
  };
  const db = await openNodeSqliteDatabase(join(directory, "actor.sqlite"));
  const runner = await openPiRunner(
    db,
    workspace,
    { url: model.url, model: "fixture", bearerFile: BEARER_FILE },
    shellEnv,
  );
  const producer = new SessionProducer(await sqliteJournal(db), runner.run);
  const [first, sibling] = [crypto.randomUUID(), crypto.randomUUID()];
  const answer = async (session: string) => {
    const request = acceptRequest(
      crypto.randomUUID(),
      "actor@1",
      runPrompt("echo $STAND_IN_API_URL $STAND_IN_TOKEN_FILE"),
      session,
    );
    await producer.accept(request);
    return (await settled(producer, request)).outcome.finalResponse;
  };
  try {
    for (const session of [first, sibling]) await workspace.leaseFiles.write(leaseOf(session), "lease");
    expect(await answer(first)).toBe(
      `Ran: https://api.example.com /run/pocketcoder/secrets/leases/sessions/${first}/cli\n`,
    );
    expect(await answer(sibling)).toBe(
      `Ran: https://api.example.com /run/pocketcoder/secrets/leases/sessions/${sibling}/cli\n`,
    );
  } finally {
    await runner.close();
    await db.close();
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
