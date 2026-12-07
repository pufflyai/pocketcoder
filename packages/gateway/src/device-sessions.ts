import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";

const idleLifetime = 30 * 24 * 60 * 60 * 1000;

export function sessionDigest(secret: string) {
  return createHash("sha256").update(secret).digest("hex");
}

export function openDeviceSessions(path: string) {
  const db = new Database(path, { create: true, strict: true });
  db.exec(`
    CREATE TABLE IF NOT EXISTS device_sessions (
      digest TEXT PRIMARY KEY,
      login_id TEXT NOT NULL UNIQUE,
      subject TEXT NOT NULL,
      binding TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS device_sessions_expiry ON device_sessions(expires_at);
  `);
  const purge = db.query("DELETE FROM device_sessions WHERE expires_at <= ?");
  const insert = db.query(
    "INSERT OR IGNORE INTO device_sessions (digest, login_id, subject, binding, expires_at) VALUES (?, ?, ?, ?, ?)",
  );
  const active = db.query<{ subject: string; binding: string }, [string, number]>(
    "SELECT subject, binding FROM device_sessions WHERE digest = ? AND expires_at > ? AND revoked = 0",
  );
  const extend = db.query(
    "UPDATE device_sessions SET expires_at = max(expires_at, ?) WHERE digest = ? AND expires_at > ? AND revoked = 0",
  );
  const revoke = db.query("UPDATE device_sessions SET revoked = 1 WHERE digest = ?");
  return {
    create(loginId: string, subject: string, binding: string, now: number) {
      purge.run(now);
      const token = `pds_${randomBytes(32).toString("base64url")}`;
      const result = insert.run(sessionDigest(token), loginId, subject, binding, now + idleLifetime);
      return result.changes ? token : undefined;
    },
    active: (digest: string, now: number) => active.get(digest, now),
    extend: (digest: string, now: number) => extend.run(now + idleLifetime, digest, now).changes > 0,
    revoke: (digest: string) => revoke.run(digest),
    close: () => db.close(),
  };
}

export type DeviceSessions = ReturnType<typeof openDeviceSessions>;
