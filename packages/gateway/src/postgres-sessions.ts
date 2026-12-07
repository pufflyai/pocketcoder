import { and, eq, gt, lte, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { boolean, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import type { Pool } from "pg";
import { type DeviceSessions, deviceIdleLifetime, newSessionToken, sessionDigest } from "./device-sessions";

const sessions = pgTable("gateway_device_sessions", {
  digest: text("digest").primaryKey(),
  loginId: text("login_id").notNull().unique(),
  subject: text("subject").notNull(),
  binding: text("binding").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  revoked: boolean("revoked").notNull().default(false),
});

export async function openPostgresSessions(pool: Pool): Promise<DeviceSessions> {
  await pool.query(`CREATE TABLE IF NOT EXISTS gateway_device_sessions (
    digest text PRIMARY KEY, login_id text NOT NULL UNIQUE, subject text NOT NULL, binding text NOT NULL,
    expires_at timestamptz NOT NULL, revoked boolean NOT NULL DEFAULT false
  )`);
  await pool.query("CREATE INDEX IF NOT EXISTS gateway_device_sessions_expiry ON gateway_device_sessions (expires_at)");
  const db = drizzle({ client: pool });
  const current = (digest: string, now: number) =>
    and(eq(sessions.digest, digest), gt(sessions.expiresAt, new Date(now)), eq(sessions.revoked, false));
  return {
    async create(loginId, subject, binding, now) {
      await db.delete(sessions).where(lte(sessions.expiresAt, new Date(now)));
      const token = newSessionToken();
      const rows = await db
        .insert(sessions)
        .values({
          digest: sessionDigest(token),
          loginId,
          subject,
          binding,
          expiresAt: new Date(now + deviceIdleLifetime),
        })
        .onConflictDoNothing()
        .returning({ digest: sessions.digest });
      return rows.length ? token : undefined;
    },
    async active(digest, now) {
      const [session] = await db
        .select({ subject: sessions.subject, binding: sessions.binding })
        .from(sessions)
        .where(current(digest, now));
      return session;
    },
    async extend(digest, now) {
      const updated = await db
        .update(sessions)
        .set({
          expiresAt: sql`greatest(${sessions.expiresAt}, ${new Date(now + deviceIdleLifetime).toISOString()}::timestamptz)`,
        })
        .where(current(digest, now))
        .returning({ digest: sessions.digest });
      return updated.length > 0;
    },
    async revoke(digest) {
      await db.update(sessions).set({ revoked: true }).where(eq(sessions.digest, digest));
    },
  };
}
