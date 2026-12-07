import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { hostLeaseFiles } from "./lease-directory";
import { WorkspaceCredentials } from "./workspace-credentials";

function credential(path: string) {
  return {
    path,
    lease_id: randomUUID(),
    credential: randomUUID(),
    purpose: "runtime-issuer" as const,
    expires_at: new Date(Date.now() + 5000).toISOString(),
  };
}

test("replacing the lease directory with a persistent symlink cannot redirect refreshes or deletion", async () => {
  const root = await mkdtemp(join(tmpdir(), "pc-held-lease-"));
  const memory = join(root, "memory");
  const moved = join(root, "moved-memory");
  const persistent = join(root, "persistent");
  await mkdir(memory, { mode: 0o700 });
  await mkdir(persistent, { mode: 0o700 });
  const path = join(memory, "runtime");
  const manager = new WorkspaceCredentials({ send: () => true, expired() {}, addSecret() {} }, hostLeaseFiles());
  try {
    await manager.install([credential(path)]);
    await rename(memory, moved);
    await symlink(persistent, memory);
    const refreshed = credential(path);
    await manager.install([refreshed]);
    expect(await readdir(persistent)).toEqual([]);
    expect(await readFile(join(moved, "runtime"), "utf8")).toBe(refreshed.credential);
    expect((await stat(join(moved, "runtime"))).mode & 0o777).toBe(0o600);
    await manager.stop();
    expect(await readdir(moved)).toEqual([]);
    expect(await readdir(persistent)).toEqual([]);
  } finally {
    await manager.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("a preexisting lease-directory symlink never receives a credential", async () => {
  const root = await mkdtemp(join(tmpdir(), "pc-initial-lease-"));
  const persistent = join(root, "persistent");
  const memory = join(root, "memory");
  await mkdir(persistent, { mode: 0o700 });
  await symlink(persistent, memory);
  const manager = new WorkspaceCredentials({ send: () => true, expired() {}, addSecret() {} }, hostLeaseFiles());
  try {
    await expect(manager.install([credential(join(memory, "runtime"))])).rejects.toThrow();
    expect(await readdir(persistent)).toEqual([]);
  } finally {
    await manager.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("one session's leases leave with it while its siblings and the workspace keep running", async () => {
  const root = await mkdtemp(join(tmpdir(), "pc-session-lease-"));
  const expired: string[] = [];
  const sent: { type: string; payload: unknown }[] = [];
  const manager = new WorkspaceCredentials(
    {
      send: (message) => sent.push(message) > 0,
      expired: () => expired.push("workspace"),
      addSecret() {},
    },
    hostLeaseFiles(),
  );
  const [closing, expiring, sibling] = [randomUUID(), randomUUID(), randomUUID()];
  const lease = (session: string, slot: string, expiresIn = 5000) => ({
    ...credential(join(root, "sessions", session, slot)),
    session_id: session,
    expires_at: new Date(Date.now() + expiresIn).toISOString(),
  });
  const files = (session: string) => readdir(join(root, "sessions", session));
  try {
    const kept = lease(sibling, "runtime");
    const installed = [lease(closing, "runtime"), lease(expiring, "runtime", 50), lease(expiring, "gateway"), kept];
    await manager.installSession(installed);
    expect(sent).toContainEqual({
      type: "credential_install_ack",
      payload: { lease_ids: installed.map((value) => value.lease_id) },
    });
    await manager.removeSession(closing);
    expect(await files(closing)).toEqual([]);
    // The expired slot goes alone; the session's other lease and its siblings stay.
    for (let i = 0; i < 100 && (await files(expiring)).length > 1; i++) await Bun.sleep(10);
    expect(await files(expiring)).toEqual(["gateway"]);
    expect(expired).toEqual([]);
    expect(await readFile(join(root, "sessions", sibling, "runtime"), "utf8")).toBe(kept.credential);
  } finally {
    await manager.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("reconnect removes session leases omitted by the controller", async () => {
  const root = await mkdtemp(join(tmpdir(), "pc-reconnect-lease-"));
  const manager = new WorkspaceCredentials({ send: () => true, expired() {}, addSecret() {} }, hostLeaseFiles());
  const setup = { ...credential(join(root, "setup")), purpose: "setup-issuer" as const };
  const withdrawn = { ...credential(join(root, "withdrawn", "runtime")), session_id: randomUUID() };
  const retained = { ...credential(join(root, "retained", "runtime")), session_id: randomUUID() };
  try {
    await manager.install([setup, withdrawn, retained]);
    await manager.install([retained], { reconcileSessions: true });
    expect(await readdir(dirname(withdrawn.path))).toEqual([]);
    expect(await readFile(retained.path, "utf8")).toBe(retained.credential);
    expect(await readFile(setup.path, "utf8")).toBe(setup.credential);
  } finally {
    await manager.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("reconnect waits for an asynchronous writer to remove an omitted lease", async () => {
  const root = await mkdtemp(join(tmpdir(), "pc-reconnect-lease-async-"));
  const files = hostLeaseFiles();
  const deleting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const manager = new WorkspaceCredentials(
    { send: () => true, expired() {}, addSecret() {} },
    {
      ...files,
      async remove(path) {
        deleting.resolve();
        await release.promise;
        files.remove(path);
      },
    },
  );
  const withdrawn = { ...credential(join(root, "session", "runtime")), session_id: randomUUID() };
  try {
    await manager.install([withdrawn]);
    let ready = false;
    const reconnect = manager.install([], { reconcileSessions: true }).then(() => {
      ready = true;
    });
    await deleting.promise;
    await Bun.sleep(0);
    expect(ready).toBe(false);
    release.resolve();
    await reconnect;
    expect(await readdir(dirname(withdrawn.path))).toEqual([]);
  } finally {
    release.resolve();
    await manager.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("session removal waits for a lease deletion started by the expiry timer", async () => {
  const root = await mkdtemp(join(tmpdir(), "pc-expired-lease-async-"));
  const files = hostLeaseFiles();
  const deleting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let acknowledged = false;
  const manager = new WorkspaceCredentials(
    {
      send(message) {
        if (message.type === "credential_remove_ack") acknowledged = true;
        return true;
      },
      expired() {},
      addSecret() {},
    },
    {
      ...files,
      async remove(path) {
        deleting.resolve();
        await release.promise;
        files.remove(path);
      },
    },
  );
  const sessionId = randomUUID();
  const path = join(root, "session", "runtime");
  try {
    await manager.install([
      { ...credential(path), session_id: sessionId, expires_at: new Date(Date.now() + 100).toISOString() },
    ]);
    await deleting.promise;
    const removing = manager.removeSession(sessionId);
    await Bun.sleep(0);
    expect(acknowledged).toBe(false);
    release.resolve();
    await removing;
    expect(acknowledged).toBe(true);
    expect(await readdir(dirname(path))).toEqual([]);
  } finally {
    release.resolve();
    await manager.stop();
    await rm(root, { recursive: true, force: true });
  }
});
