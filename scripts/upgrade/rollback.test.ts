import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPostgresTestDatabase, TEST_DATABASE_URL } from "@pstdio/pocketcoder-db/testing";
import { migrateWithRelease, PINNED_RELEASE, type ProbeTarget, pinnedRelease, runProbe } from "./previous-release";
import {
  afterCutover,
  backupDatabase,
  type Cutover,
  candidateMigrate,
  candidateOpen,
  finished,
  interruptedThenComplete,
  root,
  summary,
  type View,
  visibleOnce,
} from "./rollback-fixture";

const backends = [
  ...(TEST_DATABASE_URL ? [{ name: "PostgreSQL", postgres: true }] : []),
  { name: "PGlite", postgres: false },
];

type Resent = { requests: { requestId: string; status: number; turnId: string; state: string }[] };
type Backup = Awaited<ReturnType<typeof backupDatabase>>;

// Fall back to the backup: the kept deletion journal deletes the purged data again, and the client
// resends what it sent after cutover. Each request becomes one visible turn.
async function fallBackToBackup(release: string, backup: Backup, live: ProbeTarget, seeded: View, candidate: View) {
  const restore = { ...live, ...backup.target };
  const restored = (await runProbe(release, "observe", restore)) as View;
  expect(restored).toEqual({
    ...seeded,
    workspaces: { ...seeded.workspaces, stopped: candidate.workspaces.stopped },
    checkpoint: candidate.checkpoint,
  });
  const replayed = (await runProbe(release, "replay", restore)) as Resent;
  expect(replayed.requests.map((request) => request.state)).toEqual(["accepted", "accepted"]);
  expect(((await runProbe(release, "replay", restore)) as Resent).requests).toEqual(replayed.requests);
  const final = (await runProbe(release, "observe", restore)) as View;
  expect(final.sessions.bound.map((turn) => turn.requestId)).toEqual(
    candidate.sessions.bound.map((turn) => turn.requestId),
  );
  expect(visibleOnce(final)).toBe(true);
  return final;
}

// PC-215: the release of the pinned consumer deployment upgrades to this candidate and falls back
// to that release after the candidate accepted new turns and a purge. Every check is a public read.
describe(`upgrade from ${PINNED_RELEASE.tag} and roll back after new writes`, () => {
  test.each(backends)(
    "$name",
    async ({ name, postgres }) => {
      const release = await pinnedRelease();
      const fixture = await mkdtemp(join(tmpdir(), "pc-rollback-"));
      const database = postgres ? await createPostgresTestDatabase("pc_rollback", { migrate: false }) : undefined;
      const live: ProbeTarget = { root: fixture, databaseUrl: database?.url };
      let backup: Backup | undefined;
      try {
        // The release writes the fixture with its own code. The operator keeps a backup at cutover.
        if (database) await migrateWithRelease(release, database.url);
        await runProbe(release, "seed", live);
        const seeded = (await runProbe(release, "observe", live)) as View;
        if (database) backup = await backupDatabase(database.url);

        // An interrupted conversion is rerun to the end, then the candidate reads the same data.
        if (database) {
          await interruptedThenComplete(() => candidateMigrate(database.url), 200);
          expect(await finished(candidateMigrate(database.url))).toContain("database is up to date");
        } else await interruptedThenComplete(() => candidateOpen(fixture), 1500);
        expect(await runProbe(root, "observe", live)).toEqual(seeded);

        const cutover = (await runProbe(root, "cutover", live)) as Cutover;
        const candidate = (await runProbe(root, "observe", live)) as View;
        const lostTurnId = candidate.sessions.bound.find((turn) => turn.requestId === cutover.lost)?.turnId ?? "";
        expect(candidate).toEqual(afterCutover(seeded, cutover, lostTurnId));

        // Fall back in place: the release reads the candidate's writes, and a resent request,
        // including the one whose reply was lost, returns the original turn.
        if (database) expect(await migrateWithRelease(release, database.url)).toContain("database is up to date");
        expect(await runProbe(release, "observe", live)).toEqual(candidate);
        const resent = (await runProbe(release, "replay", live)) as Resent;
        expect(resent.requests.map((request) => request.turnId)).toEqual([cutover.turn.turnId, lostTurnId]);
        expect(await runProbe(release, "observe", live)).toEqual(candidate);
        expect(visibleOnce(candidate)).toBe(true);

        // A PGlite folder cannot be copied, and 0.15.4 backups skip filesystem checkpoints.
        const restored = backup ? await fallBackToBackup(release, backup, live, seeded, candidate) : null;

        const target = (await Bun.$`git rev-parse HEAD`.cwd(root).text()).trim();
        console.log(
          JSON.stringify({
            backend: name,
            source: PINNED_RELEASE,
            target,
            seeded: summary(seeded),
            candidate: summary(candidate),
            restored: restored && summary(restored),
          }),
        );
      } finally {
        await backup?.drop();
        await database?.drop();
        // Retained storage and checkpoints are read-only on disk.
        await Bun.$`chmod -R u+w ${fixture}`.quiet().nothrow();
        await rm(fixture, { recursive: true, force: true });
      }
    },
    600_000,
  );
});
