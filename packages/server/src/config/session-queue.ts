import { z } from "zod";

const queue = z.strictObject({
  count: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  bytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
export function sessionQueueConfig(raw: string | undefined) {
  return raw === undefined ? { count: 8, bytes: 8388608 } : queue.parse(JSON.parse(raw));
}

// How many recent events each session keeps for replay. Unset keeps every event until history deletion.
export function sessionEventRetentionConfig(raw: string | undefined) {
  return raw === undefined ? undefined : z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).parse(raw);
}

// Controllers whose workspaces this controller's sessions may attach to, by name. Clients pick a
// name, so they can never make the controller call an address the operator did not name.
export function attachTargetsConfig(raw: string | undefined) {
  if (raw === undefined) return {};
  const origin = z.url({ protocol: /^https?$/ }).transform((value, context) => {
    const url = new URL(value);
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash)
      context.addIssue({ code: "custom", message: "must be an HTTP origin without credentials or a path" });
    return url.origin;
  });
  const parsed = z.record(z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/), origin).safeParse(JSON.parse(raw));
  if (!parsed.success) throw new Error(`POCKETCODER_ATTACH_TARGETS: ${parsed.error.issues[0]?.message}`);
  return parsed.data;
}

// The managed-session settings a built server needs from the parsed configuration.
export function managedSessionDeps(config: {
  sessionSeedBytes?: number;
  sessionQueueLimits?: ReturnType<typeof sessionQueueConfig>;
  attachTargets?: Record<string, string>;
}) {
  return {
    sessionQueueLimits: config.sessionQueueLimits,
    sessionSeedBytes: config.sessionSeedBytes,
    attachTargets: config.attachTargets,
  };
}

export type SessionConfig = ReturnType<typeof sessionConfig>;
// Queue and history seed defaults keep a fresh controller usable.
export function sessionConfig(env: Record<string, string | undefined>) {
  return {
    sessionSeedBytes:
      env.POCKETCODER_SESSION_SEED_BYTES === undefined
        ? 1048576
        : z.coerce.number().int().positive().parse(env.POCKETCODER_SESSION_SEED_BYTES),
    sessionQueueLimits: sessionQueueConfig(env.POCKETCODER_SESSION_QUEUE),
    sessionEventRetention: sessionEventRetentionConfig(env.POCKETCODER_SESSION_EVENT_RETENTION),
    attachTargets: attachTargetsConfig(env.POCKETCODER_ATTACH_TARGETS),
  };
}
