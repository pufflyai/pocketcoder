// The actor's SQLite database through chord's facade, which Pi Durable and the producer journal
// both use. The database lives in the actor's storage on the Engine, so it moves with the actor.
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from "@earendil-works/chord/sqlite";
import type { RawAccess } from "rivetkit/db";

export function actorDatabase(db: RawAccess): SqliteDatabase {
  return {
    ...executor(db),
    // changes() reads the connection's last write, so nothing else may run between the two statements.
    runCounted: (sql, ...params) => db.transaction((tx) => counted(tx, sql, params)),
    transaction: (callback) => db.transaction((tx) => callback(executor(tx))),
    // The actor owns the database and closes it when it stops.
    close: async () => {},
  };
}

function executor(db: RawAccess): SqliteExecutor {
  return {
    exec: async (sql) => {
      await db.execute(sql);
    },
    run: async (sql, ...params) => {
      await db.execute(sql, ...params);
    },
    runCounted: (sql, ...params) => counted(db, sql, params),
    get: async <T extends object>(sql: string, ...params: SqliteValue[]) =>
      (await db.execute(sql, ...params))[0] as T | undefined,
    all: async <T extends object>(sql: string, ...params: SqliteValue[]) => (await db.execute(sql, ...params)) as T[],
  };
}

async function counted(db: RawAccess, sql: string, params: SqliteValue[]) {
  await db.execute(sql, ...params);
  const [row] = await db.execute<{ changes: number }>("SELECT changes() AS changes");
  return Number(row?.changes ?? 0);
}
