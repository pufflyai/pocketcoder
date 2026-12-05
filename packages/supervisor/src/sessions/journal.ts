import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

// Where a session producer keeps its journal. Writes are stored in the order they are made.
// settled() resolves once every earlier write is stored, so a reply never reports a fact
// that a crash could still lose.
export interface ProducerJournal {
  read(name: string): Promise<string | undefined>;
  write(name: string, text: string): void;
  settled(): Promise<void>;
}

// One file per execution. Each write is atomic and finishes before write() returns.
export function fileJournal(directory: string): ProducerJournal {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return {
    async read(name) {
      try {
        return await readFile(join(directory, `${name}.json`), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    },
    write(name, text) {
      const path = join(directory, `${name}.json`);
      writeFileSync(`${path}.tmp`, text, { mode: 0o600 });
      renameSync(`${path}.tmp`, path);
    },
    settled: async () => {},
  };
}
