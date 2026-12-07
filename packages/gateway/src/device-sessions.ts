import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";

export const deviceIdleLifetime = 30 * 24 * 60 * 60 * 1000;

export function sessionDigest(secret: string) {
  return createHash("sha256").update(secret).digest("hex");
}

export function newSessionToken() {
  return `pds_${randomBytes(32).toString("base64url")}`;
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
      const token = newSessionToken();
      const result = insert.run(sessionDigest(token), loginId, subject, binding, now + deviceIdleLifetime);
      return result.changes ? token : undefined;
    },
    active: (digest: string, now: number) => active.get(digest, now) ?? undefined,
    extend: (digest: string, now: number) => extend.run(now + deviceIdleLifetime, digest, now).changes > 0,
    revoke: (digest: string) => revoke.run(digest),
    close: () => db.close(),
  };
}

type MaybePromise<T> = T | Promise<T>;

export interface DeviceSessions {
  create(loginId: string, subject: string, binding: string, now: number): MaybePromise<string | undefined>;
  active(digest: string, now: number): MaybePromise<{ subject: string; binding: string } | undefined>;
  extend(digest: string, now: number): MaybePromise<boolean>;
  revoke(digest: string): MaybePromise<unknown>;
}
