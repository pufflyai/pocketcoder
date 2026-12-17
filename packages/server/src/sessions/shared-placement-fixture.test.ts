import { randomUUID } from "node:crypto";
import type { managed } from "@pstdio/pocketcoder-contracts";
import type { WorkspaceRow } from "@pstdio/pocketcoder-runtime-core";
import { eq } from "drizzle-orm";
import { fakeProducer, managedFixture } from "./managed-fixture.test";
import { createSessionRecovery, type PlacementLauncher } from "./recovery";

// The production placement owner over fixture compute: launches are real fixture workspaces,
// stops are only recorded, and credential delivery is recorded (it is tested on its own).
export async function sharedPlacement(
  run: (p: Awaited<ReturnType<typeof placementFixture>>) => Promise<void>,
  processPerTurn = true,
) {
  const producer = fakeProducer();
  const p = await placementFixture(producer, processPerTurn);
  try {
    await run(p);
  } finally {
    for (const next of p.launched) await next.dispose();
    await p.m.f.dispose();
    await producer.server.stop(true);
  }
}

async function placementFixture(producer: ReturnType<typeof fakeProducer>, processPerTurn: boolean) {
  const m = await managedFixture(producer.server.port, { processPerTurn });
  const launched: Awaited<ReturnType<typeof m.launch>>[] = [];
  const stopped: string[] = [];
  const credentials: string[] = [];
  // Whether the workspace has confirmed the session's credentials, as the credential owner reports it.
  const installed = { value: true };
  const launcher: PlacementLauncher = {
    async create(_principal, body, _key, workspaceId) {
      const next = await m.launch(workspaceId);
      launched.push(next);
      // The workspace service stores the metadata naming the session that placement launched it for.
      await m.f.context.db
        .update(m.f.context.tables.workspaces)
        .set({ metadata: body.metadata ?? {} })
        .where(eq(m.f.context.tables.workspaces.id, next.id));
      return (await m.f.store.getWorkspace(next.id)) as WorkspaceRow;
    },
    stop: async (_principal, id) => {
      stopped.push(id);
    },
  };
  // The recovery tick's clock; request activity keeps the real time.
  const clock = { offsetMs: 0 };
  const recovery = createSessionRecovery({
    store: m.f.store,
    launcher,
    now: () => new Date(Date.now() + clock.offsetMs),
    credentials: {
      deliver: async (identity) => {
        credentials.push(`deliver:${identity.sessionId}`);
        return installed.value;
      },
      revoke: async (_workspaceId, sessionId) => {
        credentials.push(`revoke:${sessionId}`);
      },
    },
  });
  async function placedSession(message = "complete") {
    const sessionId = randomUUID();
    await m.f.store.managed.sessions.create(m.keyId, { sessionId, profile: m.profileId, owner: "test-owner" });
    await m.submit(sessionId, message);
    return sessionId;
  }
  const ticks = async (count: number) => {
    for (let i = 0; i < count; i++) await recovery.tick();
  };
  const close = (sessionId: string) => m.f.store.managed.sessions.close(m.keyId, sessionId, new Date());
  const state = async (sessionId: string) => (await m.f.store.managed.sessions.get(m.keyId, sessionId)).state;
  const session = (sessionId: string) => m.f.store.managed.sessions.get(m.keyId, sessionId);
  const slots = async () => {
    const rows = await m.f.context.db.select().from(m.f.context.tables.managedCapacity);
    return rows.flatMap(({ record }) => record.sessions.filter((s) => !s.stoppedAt).map((s) => s.sessionId));
  };
  const configure = (config: Partial<managed.ProfileConfig>) =>
    m.f.store.managed.profiles.reconcile(
      m.f.principal.id,
      {
        [m.profileId]: {
          template: m.f.runtime.template.name,
          templateVersion: m.f.runtime.template.version,
          placement: "shared",
          limits: { workspacesPerOwner: 5, sessionsPerWorkspace: 8 },
          dispatchDeadlineSeconds: 600,
          ...config,
        },
      },
      {},
    );
  return {
    m,
    producer,
    launched,
    stopped,
    credentials,
    installed,
    clock,
    placedSession,
    ticks,
    close,
    state,
    session,
    slots,
    configure,
  };
}
