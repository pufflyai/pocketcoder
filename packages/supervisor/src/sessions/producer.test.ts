import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digestOf, ProducerObservationSchema } from "@pstdio/pocketcoder-contracts";
import { echoRunner } from "./echo";
import { envelope } from "./fixture.test";
import { fileJournal } from "./journal";
import { SessionProducer } from "./producer";
import { SessionRunError } from "./run-error";

test("native sessions keep canonical revisions through completion, replay and restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pc-session-"));
  try {
    const producer = new SessionProducer(fileJournal(directory), echoRunner);
    const input = envelope();
    await producer.accept(input);
    let snapshot = await producer.lookup(input.acceptance.execution);
    while (snapshot.phase !== "terminal") {
      await Bun.sleep(5);
      snapshot = await producer.lookup(input.acceptance.execution);
    }
    const parsed = ProducerObservationSchema.parse(snapshot);
    expect(parsed.phase).toBe("terminal");
    if (parsed.phase === "absent") throw new Error("Missing execution");
    expect(parsed.messages?.find((message) => message.role === "assistant")?.parts).toEqual([
      { type: "text", text: `echo: ${input.acceptance.input.message}` },
    ]);
    expect(parsed.messages?.at(-1)?.identity?.fact).toEqual({ type: "turn_terminal", outcome: "completed" });
    expect(await producer.accept(input)).toEqual(snapshot);
    const restarted = new SessionProducer(fileJournal(directory), echoRunner);
    expect(await restarted.lookup(input.acceptance.execution)).toEqual(snapshot);
    expect(await restarted.ack(input.acceptance.execution, input.acceptance.fingerprint)).toEqual(snapshot);
    expect(await restarted.accept(input)).toEqual(snapshot);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test.each(["part", "turn"])("an oversized %s ends with a valid failed journal that can replay", async (limit) => {
  const directory = await mkdtemp(join(tmpdir(), "pc-session-limit-"));
  try {
    const producer = new SessionProducer(fileJournal(directory), async ({ emit }) => {
      if (limit === "part") emit("too-large", "assistant", [{ type: "text", text: "x".repeat(256 * 1024 + 1) }]);
      else
        for (let index = 0; index < 80; index++)
          emit(`tool:${index}`, "tool", [
            {
              type: "tool",
              call_id: String(index),
              name: "read",
              status: "completed",
              input: {},
              output: "x".repeat(200 * 1024),
            },
          ]);
    });
    const input = envelope();
    await producer.accept(input);
    await producer.quiesce();
    const result = ProducerObservationSchema.parse(await producer.lookup(input.acceptance.execution));
    expect(result).toMatchObject({ phase: "terminal", outcome: { status: "failed" } });
    if (result.phase === "absent") throw new Error("Missing journal");
    expect(result.messages?.find((message) => message.parts?.some((part) => part.type === "error"))).toBeDefined();
    expect(result.messages?.every(Boolean)).toBe(true);
    const restarted = new SessionProducer(fileJournal(directory), echoRunner);
    expect(await restarted.lookup(input.acceptance.execution)).toEqual(result);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("native sessions reject changed requests and fence an accept that arrives after cancellation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pc-session-"));
  try {
    const producer = new SessionProducer(fileJournal(directory), echoRunner);
    const input = envelope();
    await producer.accept(input);
    const { fingerprint: _, ...facts } = input.acceptance;
    const changed = { ...facts, input: { message: "changed" } };
    await expect(
      producer.accept({ ...input, acceptance: { ...changed, fingerprint: digestOf(changed) } }),
    ).rejects.toThrow("fingerprint");
    const unseen = envelope();
    const canceled = await producer.cancel(unseen.acceptance.execution, unseen.acceptance.fingerprint);
    expect(canceled.phase).toBe("canceled");
    expect(await producer.accept(unseen)).toEqual(canceled);
    const restarted = new SessionProducer(fileJournal(directory), echoRunner);
    expect(await restarted.accept(unseen)).toEqual(canceled);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a concurrent accept cannot replace a cancellation for an unseen execution", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pc-concurrent-cancel-"));
  const input = envelope();
  const storage = fileJournal(directory);
  const missing = await storage.read(digestOf(input.acceptance.execution).slice(7));
  let runs = 0;
  const producer = new SessionProducer({ ...storage, read: () => Promise.resolve(missing) }, async () => {
    runs++;
  });
  try {
    const canceled = producer.cancel(input.acceptance.execution, input.acceptance.fingerprint);
    const accepted = producer.accept(input);
    expect(await accepted).toEqual(await canceled);
    await producer.quiesce();
    expect(runs).toBe(0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("native cancellation closes unfinished tool parts before the terminal fact", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pc-cancel-tool-"));
  try {
    const producer = new SessionProducer(fileJournal(directory), async ({ emit }) => {
      emit("tool:1", "tool", [
        { type: "tool", call_id: "1", name: "bash", status: "running", input: { command: "sleep 100" } },
      ]);
      return "canceled";
    });
    const input = envelope();
    await producer.accept(input);
    await producer.quiesce();
    const result = await producer.lookup(input.acceptance.execution);
    expect(result).toMatchObject({ phase: "canceled", outcome: { status: "canceled" } });
    expect("messages" in result && result.messages?.find((m) => m.role === "tool")?.parts?.[0]).toMatchObject({
      status: "canceled",
      ended_at: expect.any(String),
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("mandatory tool finalization cannot strand a journal at its output bound", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pc-finalization-bound-"));
  try {
    const producer = new SessionProducer(fileJournal(directory), async ({ emit, acceptance }) => {
      for (let i = 0; i < 30; i++)
        emit(`tool:${i}`, "tool", [
          {
            type: "tool",
            call_id: String(i),
            name: "read",
            status: "running",
            input: {},
            output: "x".repeat(200 * 1024),
          },
        ]);
      const part = {
        type: "tool" as const,
        call_id: "large",
        name: "read",
        status: "running" as const,
        input: {},
        output: "",
      };
      emit("large", "tool", [part]);
      const snapshot = await producer.lookup(acceptance.execution);
      if (snapshot.phase === "absent") throw new Error("Missing request");
      const fill = 4 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(snapshot.messages)) - 10;
      emit("large", "tool", [{ ...part, output: "x".repeat(fill) }]);
    });
    const input = envelope();
    await producer.accept(input);
    await producer.quiesce();
    const result = await producer.lookup(input.acceptance.execution);
    expect(result.phase).toBe("terminal");
    expect("messages" in result && result.messages?.find((m) => m.role === "tool")?.parts?.[0]).toMatchObject({
      status: "failed",
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the terminal journal is durable before its canonical fact is published", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pc-terminal-publish-"));
  const input = envelope();
  const observations: Promise<unknown>[] = [];
  try {
    const producer = new SessionProducer(fileJournal(directory), echoRunner, (message) => {
      if (message.identity?.fact?.type === "turn_terminal")
        observations.push(new SessionProducer(fileJournal(directory), echoRunner).lookup(input.acceptance.execution));
    });
    await producer.accept(input);
    await producer.quiesce();
    expect(await Promise.all(observations)).toEqual([
      expect.objectContaining({ phase: "terminal", outcome: expect.objectContaining({ status: "completed" }) }),
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the producer holds terminal notifications while an asynchronous journal write is pending", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pc-pending-terminal-"));
  const storage = fileJournal(directory);
  const blocked = Promise.withResolvers<void>();
  const writingTerminal = Promise.withResolvers<void>();
  let pending = Promise.resolve();
  let terminalFacts = 0;
  const producer = new SessionProducer(
    {
      ...storage,
      write(name, data) {
        pending = pending.then(async () => {
          if (JSON.parse(data).snapshot.outcome?.status === "completed") {
            writingTerminal.resolve();
            await blocked.promise;
          }
          storage.write(name, data);
        });
      },
      settled: () => pending,
    },
    echoRunner,
    (message) => {
      if (message.identity?.fact?.type === "turn_terminal") terminalFacts++;
    },
  );
  try {
    await producer.accept(envelope());
    await writingTerminal.promise;
    expect(terminalFacts).toBe(0);
    blocked.resolve();
    await producer.quiesce();
    expect(terminalFacts).toBe(1);
  } finally {
    blocked.resolve();
    await pending;
    await rm(directory, { recursive: true, force: true });
  }
});

test.each(["throw", "disconnected"])("a %s notification leaves its turn for full journal replay", async (failure) => {
  const directory = await mkdtemp(join(tmpdir(), "pc-failed-notification-"));
  const storage = fileJournal(directory);
  const [first, next] = [envelope(), envelope()];
  const completed: string[] = [];
  const producer = new SessionProducer(storage, echoRunner, (message) => {
    const identity = message.identity;
    if (identity?.turn_id === first.conversationIdentity.turn_id && identity.fact?.type === "final_response") {
      if (failure === "throw") throw new Error("Notification delivery failed");
      return false;
    }
    if (identity?.fact?.type === "turn_terminal") completed.push(identity.turn_id);
  });
  try {
    await producer.accept(first);
    await producer.accept(next);
    await producer.quiesce();
    expect(completed).toEqual([next.conversationIdentity.turn_id]);
    const replay = await new SessionProducer(storage, echoRunner).lookup(first.acceptance.execution);
    if (replay.phase === "absent") throw new Error("Missing execution");
    expect(replay.phase).toBe("terminal");
    expect(replay.messages?.map((message) => message.identity?.fact?.type)).toContain("final_response");
    expect(replay.messages?.at(-1)?.identity?.fact?.type).toBe("turn_terminal");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("lookup after a restart returns an interrupted turn without publishing a partial terminal fact", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pc-interrupted-lookup-"));
  const input = envelope();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const first = new SessionProducer(fileJournal(directory), async ({ emit }) => {
    emit("partial", "assistant", [{ type: "text", text: "Partial answer" }]);
    started.resolve();
    await release.promise;
  });
  const live: string[] = [];
  const restarted = new SessionProducer(fileJournal(directory), echoRunner, (message) => {
    if (message.identity?.fact?.type === "turn_terminal") live.push(message.identity.turn_id);
  });
  try {
    await first.accept(input);
    await started.promise;
    const replay = await restarted.lookup(input.acceptance.execution);
    await restarted.quiesce();
    expect(live).toEqual([]);
    if (replay.phase === "absent") throw new Error("Missing execution");
    expect(replay).toMatchObject({ outcome: { status: "lost" } });
    expect(replay.messages?.map((message) => message.parts).flat()).toContainEqual({
      type: "text",
      text: "Partial answer",
    });
    expect(replay.messages?.at(-1)?.identity?.fact?.type).toBe("turn_terminal");
  } finally {
    release.resolve();
    await first.quiesce();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a runner's saved recovery point is reported with the completed outcome, and grants are not journaled", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pc-session-"));
  try {
    const recovery = {
      url: "http://controller.test/v1/agent/recovery-points/p/archive",
      token: "secret-upload-token-0123456789-abcdef",
      pointId: crypto.randomUUID(),
      workspaceId: crypto.randomUUID(),
      templateDigest: digestOf("template"),
      generation: 1,
    };
    const seen: unknown[] = [];
    const producer = new SessionProducer(fileJournal(directory), async (run) => {
      seen.push(run.recovery);
      return { recoveryPoint: { id: run.recovery?.pointId ?? "", archiveDigest: digestOf("archive") } };
    });
    const input = envelope();
    await producer.accept({ ...input, recovery });
    let snapshot = await producer.lookup(input.acceptance.execution);
    while (snapshot.phase !== "terminal") {
      await Bun.sleep(5);
      snapshot = await producer.lookup(input.acceptance.execution);
    }
    expect(seen).toEqual([recovery]);
    expect(snapshot).toMatchObject({
      outcome: { status: "completed", recoveryPoint: { id: recovery.pointId, archiveDigest: digestOf("archive") } },
    });
    const journal = await Array.fromAsync(new Bun.Glob("*.json").scan(directory));
    for (const file of journal) expect(await Bun.file(join(directory, file)).text()).not.toContain(recovery.token);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a runner failure that names its reason reports it with the failed outcome", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pc-session-"));
  try {
    const producer = new SessionProducer(fileJournal(directory), async () => {
      throw new SessionRunError("restore_failed", "Recovery point download failed with HTTP 401.");
    });
    const input = envelope();
    await producer.accept(input);
    let snapshot = await producer.lookup(input.acceptance.execution);
    while (snapshot.phase !== "terminal") {
      await Bun.sleep(5);
      snapshot = await producer.lookup(input.acceptance.execution);
    }
    expect(snapshot).toMatchObject({ outcome: { status: "failed", reasonCode: "restore_failed" } });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
