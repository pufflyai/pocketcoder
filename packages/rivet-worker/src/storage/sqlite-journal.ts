import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import type { ProducerJournal } from "@pstdio/pocketcoder-supervisor/embedded";

// The producer journal in the actor's database, so a restarted or moved actor still answers for
// every request it accepted. Writes are queued in order; settled() waits for the queue.
export async function sqliteJournal(db: SqliteDatabase): Promise<ProducerJournal> {
  await db.exec("CREATE TABLE IF NOT EXISTS producer_journal (name TEXT PRIMARY KEY, entry TEXT NOT NULL) STRICT");
  let queue = Promise.resolve();
  return {
    async read(name) {
      await queue;
      return (await db.get<{ entry: string }>("SELECT entry FROM producer_journal WHERE name = ?", name))?.entry;
    },
    write(name, text) {
      // A failed write fails every later reply, so no reply reports a fact the journal lost.
      queue = queue.then(() =>
        db.run(
          "INSERT INTO producer_journal (name, entry) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET entry = excluded.entry",
          name,
          text,
        ),
      );
    },
    settled: () => queue,
  };
}
