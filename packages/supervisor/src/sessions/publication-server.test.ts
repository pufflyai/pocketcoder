import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { envelope } from "./fixture.test";
import { fileJournal } from "./journal";
import { SessionProducer, type SessionRun } from "./producer";
import { publicationServer } from "./publication-server";

// Rivet keeps one agent process per conversation, so one endpoint serves each of its requests in turn.
test("a conversation's publication endpoint publishes for whichever request is running, and none after", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pc-publication-server-")));
  let active: SessionRun | undefined;
  let server: ReturnType<typeof publicationServer>;
  const publish = (name: string) =>
    fetch(server?.environment.POCKETCODER_PUBLICATION_URL ?? "", {
      method: "POST",
      headers: { authorization: `Bearer ${server?.environment.POCKETCODER_PUBLICATION_TOKEN}` },
      body: JSON.stringify({ path: join(directory, name), name, mediaType: "text/plain" }),
    });
  const producer = new SessionProducer(fileJournal(join(directory, "journal")), async (run) => {
    active = run;
    server ??= publicationServer(() => active);
    const name = `${run.identity.request_id}.txt`;
    await writeFile(join(directory, name), name);
    expect((await publish(name)).status).toBe(200);
    active = undefined;
  });
  try {
    for (const input of [envelope(), envelope()]) {
      await producer.accept({ ...input, publicationPolicy: { roots: [directory], bytes: 1024, files: 1 } });
      let snapshot = await producer.lookup(input.acceptance.execution);
      while (snapshot.phase !== "terminal") {
        await Bun.sleep(10);
        snapshot = await producer.lookup(input.acceptance.execution);
      }
      expect(snapshot).toMatchObject({ phase: "terminal", publication: { complete: true, objects: [{}] } });
    }
    await writeFile(join(directory, "late.txt"), "late");
    expect((await publish("late.txt")).status).toBe(409);
  } finally {
    server?.stop();
    await producer.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});
