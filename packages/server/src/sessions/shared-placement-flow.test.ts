import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { sharedPlacement } from "./shared-placement-fixture.test";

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
