import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitForSeededKey } from "./key-sync";

test("the bootstrap reads a team key written after the job starts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pc247-key-sync-"));
  const path = join(directory, "team-api-key");
  try {
    await Bun.write(path, "");
    const readKey = waitForSeededKey(path, Date.now() + 500, 10);
    await Bun.sleep(30);
    await Bun.write(path, "fixture-key\n");
    expect(await readKey).toBe("fixture-key");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
