import { expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import type { Transaction } from "../../database/context";
import { TEST_STORE_DRIVER } from "../../test-fixtures";
import { lockStorageCapacity } from "../persistence/reservation-capacity";
import { sessionWriter } from "../sessions/observations";
import { bindCompute, managedFixture, provision } from "./fixture.test";

type Fixture = Awaited<ReturnType<typeof managedFixture>>;

// Let the other transaction reach the held lock before checking what else it locked.
async function waitForBlockedTransaction(f: Fixture, tx: Transaction) {
  const [holder] = await tx
    .select({ pid: sql<number>`pg_backend_pid()` })
    .from(f.context.tables.principals)
    .where(eq(f.context.tables.principals.id, f.principal.id));
  if (!holder) throw new Error("Missing lock holder");
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const blocking = await f.query("select pid from pg_stat_activity where $1::integer = any(pg_blocking_pids(pid))", [
      holder.pid,
    ]);
    if (blocking.length) return;
    await Bun.sleep(10);
  }
  throw new Error("The competing transaction never reached the held lock");
}

const postgresTest = test.skipIf(TEST_STORE_DRIVER !== "postgres");

postgresTest("purge finishes without locking out a concurrent close holding storage", async () => {
  const f = await managedFixture();
  let finishing: Promise<PromiseSettledResult<boolean>[]> | undefined;
  try {
    await provision(f);
    const at = new Date();
    const id = { principalId: f.principal.id, sessionId: f.sessionId };
    const { managedSessions } = f.context.tables;
    await f.store.managed.sessions.close(f.keyId, f.sessionId, at);
    await f.store.managed.purges.accept(f.keyId, f.sessionId, at);

    await f.context.db.transaction(async (tx) => {
      await lockStorageCapacity(f.context, tx);
      finishing = Promise.allSettled([f.store.managed.purges.finish(id, at)]);
      await waitForBlockedTransaction(f, tx);
      await tx.select().from(managedSessions).where(sessionWriter(f.context).where(id)).for("update", { noWait: true });
    });
    expect(await finishing).toEqual([{ status: "fulfilled", value: true }]);
  } finally {
    await finishing;
    await f.dispose();
  }
});

for (const kind of ["purge", "idle"] as const) {
  postgresTest(`${kind} drain leaves capacity available to a transaction holding its session`, async () => {
    const f = await managedFixture();
    let draining: Promise<PromiseSettledResult<void>[]> | undefined;
    try {
      f.profile.idleSeconds = 60;
      await provision(f);
      const id = { principalId: f.principal.id, sessionId: f.sessionId };
      const workspaceId = await bindCompute(f);
      await f.store.managed.capacity.place({ ...id, workspaceId, generation: 1 });
      const at = new Date(Date.now() + 61_000);
      const { managedCapacity, principals } = f.context.tables;
      await f.context.db.transaction(async (tx) => {
        await sessionWriter(f.context).read(tx, id);
        const capacity = f.store.managed.capacity;
        draining = Promise.allSettled([
          kind === "purge" ? capacity.drainForPurge(workspaceId, at) : capacity.drainIdle(at),
        ]);
        await waitForBlockedTransaction(f, tx);
        // Writing a session observation needs a foreign-key lock on its principal.
        await tx.select().from(principals).where(eq(principals.id, id.principalId)).for("key share", { noWait: true });
        await tx
          .select()
          .from(managedCapacity)
          .where(eq(managedCapacity.workspaceId, workspaceId))
          .for("update", { noWait: true });
      });
      expect(await draining).toEqual([{ status: "fulfilled", value: undefined }]);
      expect(await f.store.managed.capacity.drains()).toEqual([{ workspaceId, principalId: f.principal.id }]);
    } finally {
      await draining;
      await f.dispose();
    }
  });
}
