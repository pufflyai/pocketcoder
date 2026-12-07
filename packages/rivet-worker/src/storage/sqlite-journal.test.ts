import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { echoRunner, SessionProducer } from "@pstdio/pocketcoder-supervisor/embedded";
import { acceptRequest } from "../testing/requests";
import { sqliteJournal } from "./sqlite-journal";

test("a producer restarted on the same database still answers for its earlier requests", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pc-rivet-journal-"));
  const path = join(directory, "actor.sqlite");
  const request = acceptRequest(crypto.randomUUID(), "actor@1", "hello");
  try {
    const first = await openNodeSqliteDatabase(path);
    const producer = new SessionProducer(await sqliteJournal(first), echoRunner);
    await producer.accept(request);
    let snapshot = await producer.lookup(request.acceptance.execution);
    while (snapshot.phase !== "terminal") snapshot = await producer.lookup(request.acceptance.execution);
    await first.close();

    const second = await openNodeSqliteDatabase(path);
    const restarted = new SessionProducer(await sqliteJournal(second), echoRunner);
    expect(await restarted.lookup(request.acceptance.execution)).toEqual(snapshot);
    expect(snapshot.messages?.at(-2)?.content).toBe("echo: hello");
    await second.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
