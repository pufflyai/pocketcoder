import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { managed } from "@pstdio/pocketcoder-contracts";
import type { WorkspaceRow } from "@pstdio/pocketcoder-runtime-core";
import { eq } from "drizzle-orm";
import { fakeProducer, managedFixture } from "./managed-fixture.test";
import { createSessionRecovery, type PlacementLauncher } from "./recovery";

// The production placement owner over fixture compute: launches are real fixture workspaces,
// stops are only recorded, and credential delivery is recorded (it is tested on its own).
async function sharedPlacement(run: (p: Awaited<ReturnType<typeof placementFixture>>) => Promise<void>) {
  const producer = fakeProducer();
  const p = await placementFixture(producer);
  try {
    await run(p);
  } finally {
    for (const next of p.launched) await next.dispose();
    await p.m.f.dispose();
    await producer.server.stop(true);
  }
}

async function placementFixture(producer: ReturnType<typeof fakeProducer>) {
  const m = await managedFixture(producer.server.port);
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
    configure,
  };
}

test("a shared session joins compute with room, and closing one session leaves its siblings running", async () => {
  await sharedPlacement(async (p) => {
    const first = await p.placedSession();
    await p.ticks(1); // launches and records the first placement
    const second = await p.placedSession();
    // Binds the first while the second joins its workspace, then binds the second and observes both ready.
    await p.ticks(3);
    expect(p.launched).toHaveLength(1);
    for (const sessionId of [first, second]) expect(await p.state(sessionId)).toBe("ready");
    expect(new Set(p.credentials)).toEqual(new Set([`deliver:${first}`, `deliver:${second}`]));

    await p.close(first);
    await p.ticks(3);
    expect(p.stopped).toEqual([]);
    expect(p.credentials).toContain(`revoke:${first}`);
    expect(p.credentials).not.toContain(`revoke:${second}`);
    expect(await p.state(second)).toBe("ready");

    await p.close(second);
    await p.ticks(3);
    expect(new Set(p.stopped)).toEqual(new Set(p.launched.map((next) => next.id)));
  });
});

test("a session closed before it binds never keeps shared compute alive", async () => {
  await sharedPlacement(async (p) => {
    const first = await p.placedSession();
    await p.ticks(3);
    const joiner = await p.placedSession();
    await p.ticks(1); // the joiner holds a process slot but has not bound yet
    await p.close(joiner);
    await p.ticks(3);
    await p.close(first);
    await p.ticks(4);
    expect(new Set(p.stopped)).toEqual(new Set(p.launched.map((next) => next.id)));
  });
});

test("a shared session launches new compute once the joined workspace is at its process limit", async () => {
  await sharedPlacement(async (p) => {
    await p.m.f.store.managed.profiles.reconcile(
      p.m.f.principal.id,
      {
        [p.m.profileId]: {
          template: p.m.f.runtime.template.name,
          templateVersion: p.m.f.runtime.template.version,
          placement: "shared",
          limits: { workspacesPerOwner: 5, sessionsPerWorkspace: 1 },
          dispatchDeadlineSeconds: 600,
        },
      },
      {},
    );
    await p.placedSession();
    await p.ticks(1);
    await p.placedSession();
    await p.ticks(1);
    expect(p.launched).toHaveLength(2);
  });
});

test("a session never joins compute whose producer cannot run conversations side by side", async () => {
  await sharedPlacement(async (p) => {
    await p.placedSession();
    await p.ticks(3);
    const workspace = await p.m.f.store.getWorkspace(p.launched[0]?.id ?? "");
    const registration = structuredClone(workspace?.runtimeRegistration);
    if (!workspace || !registration?.producer) throw new Error("Missing installed producer");
    registration.producer.capabilities = registration.producer.capabilities.filter(
      (capability) => capability !== "parallel-conversations",
    );
    await p.m.f.context.db
      .update(p.m.f.context.tables.workspaces)
      .set({ runtimeRegistration: registration })
      .where(eq(p.m.f.context.tables.workspaces.id, workspace.id));
    const second = await p.placedSession();
    await p.ticks(4);
    expect(p.launched).toHaveLength(2);
    expect(await p.state(second)).toBe("ready");
  });
});

test("a session becomes ready only once its workspace confirmed its credentials", async () => {
  await sharedPlacement(async (p) => {
    p.installed.value = false;
    const sessionId = await p.placedSession();
    await p.ticks(4);
    expect(await p.state(sessionId)).toBe("provisioning");
    p.installed.value = true;
    await p.ticks(1);
    expect(await p.state(sessionId)).toBe("ready");
  });
});

test("a ready session whose credentials are no longer confirmed goes back to provisioning", async () => {
  await sharedPlacement(async (p) => {
    const sessionId = await p.placedSession();
    await p.ticks(3);
    expect(await p.state(sessionId)).toBe("ready");
    p.installed.value = false;
    await p.ticks(1);
    expect(await p.state(sessionId)).toBe("provisioning");
    p.installed.value = true;
    await p.ticks(1);
    expect(await p.state(sessionId)).toBe("ready");
  });
});

test("a workspace idle past its profile's warm period is drained, and its session suspends until new work", async () => {
  await sharedPlacement(async (p) => {
    await p.configure({ idleSeconds: 60 });
    const sessionId = await p.placedSession();
    await p.ticks(3);
    await p.m.settle();
    expect(await p.state(sessionId)).toBe("ready");

    p.clock.offsetMs = 30_000;
    await p.ticks(2);
    expect(p.stopped).toEqual([]);

    // The fixture only records stops, so each later tick asks to stop the draining compute again.
    p.clock.offsetMs = 61_000;
    await p.ticks(2);
    expect([...new Set(p.stopped)]).toEqual(p.launched.map((next) => next.id));
    expect(await p.session(sessionId)).toMatchObject({ state: "suspended", reasonCode: "workspace_idle" });
  });
});

test("queued work and profiles without a warm period keep idle compute", async () => {
  await sharedPlacement(async (p) => {
    const quiet = await p.placedSession();
    await p.ticks(3);
    await p.m.settle();
    p.clock.offsetMs = 24 * 60 * 60_000;
    await p.ticks(2);
    expect(p.stopped).toEqual([]);

    await p.configure({ idleSeconds: 60 });
    await p.m.submit(quiet, "complete");
    await p.ticks(2);
    expect(p.stopped).toEqual([]);
    expect(await p.state(quiet)).toBe("ready");
  });
});

test("a sixth chat borrows one idle slot and the displaced chat resumes with its history", async () => {
  await sharedPlacement(async (p) => {
    await p.configure({ limits: { workspacesPerOwner: 1, sessionsPerWorkspace: 5 } });
    const first = await p.placedSession();
    await p.ticks(3);
    const chats = [first];
    for (let i = 1; i < 5; i++) chats.push(await p.placedSession());
    await p.ticks(3);
    await p.m.settle();
    expect(p.producer.sent("complete")).toHaveLength(5);

    await p.placedSession("complete sixth");
    await p.ticks(5);
    await p.m.settle();
    expect(p.producer.sent("complete sixth")).toHaveLength(1);
    const suspended = (await Promise.all(chats.map(p.session))).filter((s) => s.state === "suspended");
    expect(suspended).toHaveLength(1);
    const displaced = suspended[0]?.sessionId;
    if (!displaced) throw new Error("Missing displaced session");
    expect(p.credentials.filter((action) => action.startsWith("revoke:"))).toEqual([`revoke:${displaced}`]);

    await p.m.submit(displaced, "complete again");
    await p.ticks(5);
    await p.m.settle();
    expect(p.producer.sent("complete again")).toHaveLength(1);
    expect(p.producer.sent("complete again")[0]?.priorMessages).toEqual([
      { role: "user", content: "complete" },
      { role: "assistant", content: "done:complete" },
    ]);
    expect(p.launched).toHaveLength(1);
    expect(p.stopped).toEqual([]);
  });
});

test("a full workspace waits for cancel, then reuses only the canceled chat's slot", async () => {
  await sharedPlacement(async (p) => {
    await p.configure({ limits: { workspacesPerOwner: 1, sessionsPerWorkspace: 2 } });
    const running = await p.placedSession("keep running");
    await p.ticks(3);
    const canceling = await p.placedSession("cancel me");
    await p.ticks(3);
    await p.m.settle();
    const waiting = await p.placedSession("waiting");
    await p.ticks(3);
    await p.m.settle();
    expect(p.producer.sent("waiting")).toHaveLength(0);
    expect(p.credentials.filter((action) => action.startsWith("revoke:"))).toEqual([]);

    await p.m.f.store.managed.sessions.cancel(p.m.keyId, canceling, new Date());
    await p.m.settle();
    await p.ticks(5);
    await p.m.settle();
    expect(p.producer.sent("waiting")).toHaveLength(1);
    expect(await p.state(waiting)).toBe("ready");
    expect(await p.state(canceling)).toBe("suspended");
    expect(await p.state(running)).toBe("ready");
    expect(p.producer.sent("keep running")).toHaveLength(1);

    await p.m.submit(canceling, "complete after cancel");
    await p.ticks(3);
    await p.m.settle();
    expect(p.producer.sent("complete after cancel")).toHaveLength(0);
    await p.m.f.store.managed.sessions.cancel(p.m.keyId, waiting, new Date());
    await p.m.settle();
    await p.ticks(5);
    await p.m.settle();
    expect(p.producer.sent("complete after cancel")).toHaveLength(1);
    expect(p.stopped).toEqual([]);
  });
});

test("a message during slot handoff waits for a new binding", async () => {
  await sharedPlacement(async (p) => {
    await p.configure({ limits: { workspacesPerOwner: 1, sessionsPerWorkspace: 1 } });
    const first = await p.placedSession();
    await p.ticks(3);
    await p.m.settle();
    const id = { principalId: p.m.f.principal.id, sessionId: first };
    const { sessions } = p.m.f.store.managed;
    await sessions.appendObservation(id, (await p.session(first)).revision, "suspended", "yielding_slot");

    await p.m.submit(first, "complete after handoff");
    await p.m.settle();
    expect(p.producer.sent("complete after handoff")).toHaveLength(0);
    await p.ticks(5);
    await p.m.settle();
    expect(p.producer.sent("complete after handoff")).toHaveLength(1);
    expect(await sessions.binding(p.m.keyId, first)).toMatchObject({ generation: 2 });
  });
});
