import { expect, setSystemTime, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { issueMachineKey } from "@pstdio/pocketcoder-auth";
import { createTestStoreFactory } from "@pstdio/pocketcoder-db/testing";
import { authed, createTestBody, createTestServer } from "../testing/test-server.test";
import { PreviewGrants } from "./grants";
import { PreviewSessions } from "./sessions";

const createStore = createTestStoreFactory();
test("cloud opens require durable per-user grants, enforce revisions and reject revoked cookies", async () => {
  const server = await createTestServer(await createStore(), {}, undefined, {
    publicViews: {
      apiOrigin: "https://api.example.org",
      origin: "https://views.example.net",
      parents: [],
      trustedIngress: [],
    },
  });
  const owner = await server.store.getMachineKeyWithPrincipal(server.keyId);
  const template = await server.store.getTemplate("fixture-echo");
  if (!owner || !template) throw new Error("missing fixture");
  await server.store.updatePrincipal(owner.principal.id, [...owner.principal.scopes, "previews:open"], ["*"]);
  await server.store.upsertTemplate({
    ...template,
    version: "2.0.0",
    digest: `sha256:${"f".repeat(64)}`,
    spec: { ...template.spec, previews: { web: { port: 3000 } } },
  });
  const created = await server.app.request(
    "/v1/workspaces",
    authed(server.token, { method: "POST", headers: { "idempotency-key": randomUUID() }, body: createTestBody() }),
  );
  const { id } = (await created.json()) as { id: string };
  await server.scheduler.tick();
  await server.store.transition(id, { from: ["provisioning"], to: "connected", at: new Date() });
  await server.store.transition(id, { from: ["connected"], to: "ready", at: new Date() });
  const base = `https://api.example.org/v1/workspaces/${id}`;
  const post = (path: string, body: object) =>
    server.app.request(base + path, authed(server.token, { method: "POST", body: JSON.stringify(body) }));
  expect((await post("/previews/web", { session: { mode: "top_level" } })).status).toBe(400);
  const grantId = randomUUID();
  const input = {
    id: grantId,
    subject: "U",
    accessRevision: "r1",
    previews: ["web"],
    ceilingAt: new Date(Date.now() + 60000).toISOString(),
  };
  const grant = await post("/preview-grants", input);
  expect(grant.status).toBe(201);
  expect((await post("/preview-grants", { ...input, accessRevision: "r2" })).status).toBe(409);
  const workspace = await server.store.getWorkspace(id);
  if (!workspace) throw new Error("Missing workspace");
  const grants = new PreviewGrants(server.store);
  await expect(grants.get({ ...workspace, id: randomUUID() }, server.keyId, grantId)).rejects.toThrow();
  await expect(
    grants.get({ ...workspace, providerRef: { kind: "fixture", id: "replacement" } }, server.keyId, grantId),
  ).rejects.toThrow();
  const minted = await post("/previews/web", { grantId, session: { mode: "top_level" } });
  expect(minted.status).toBe(201);
  const { url } = (await minted.json()) as { url: string };
  expect((await post(`/preview-grants/${grantId}/renew`, { accessRevision: "r1" })).status).toBe(200);
  const exchanged = await server.app.request(url);
  expect(exchanged.status).toBe(303);
  expect((await server.app.request(url)).status).toBe(401);
  const cookie = exchanged.headers.get("set-cookie")?.split(";")[0] ?? "";
  const check = new URL("/.pc/check", url);
  expect((await server.app.request(check, { headers: { cookie } })).status).toBe(204);
  expect((await post(`/preview-grants/${grantId}/renew`, { accessRevision: "r2" })).status).toBe(401);
  expect((await post(`/preview-grants/${grantId}/revoke`, {})).status).toBe(200);
  expect((await server.app.request(check, { headers: { cookie } })).status).toBe(401);
  expect((await post(`/preview-grants/${grantId}/renew`, { accessRevision: "r1" })).status).toBe(401);
  const longId = randomUUID();
  const deadline = workspace.deadlineAt;
  expect(deadline.getTime() - Date.now()).toBeGreaterThan(3_600_000);
  const extended = await post("/preview-grants", {
    ...input,
    id: longId,
    lifetime: "ceiling",
    ceilingAt: deadline.toISOString(),
  });
  expect(extended.status).toBe(201);
  const same = { ...input, id: longId, ceilingAt: deadline.toISOString() };
  const replay = await post("/preview-grants", same);
  expect(replay.status).toBe(200);
  expect(((await replay.json()) as { expiresAt: string }).expiresAt).toBe(deadline.toISOString());
  const short = { ...same, id: randomUUID() };
  const lease = await post("/preview-grants", short);
  const retry = await post("/preview-grants", { ...short, lifetime: "ceiling" });
  expect(retry.status).toBe(200);
  expect(await retry.json()).toEqual(await lease.json());

  const sessions = new PreviewSessions(server.store, server.service);
  const localStart = Date.now();
  const loopback = () => sessions.mint(id, "web", base, server.keyId, false, { mode: "local" }, longId);
  const local = await loopback();
  const opened = await sessions.exchange(local.token, base);
  expect(opened.session.expires).toBeLessThanOrEqual(Date.now() + 60_000);
  const unopened = await loopback();
  try {
    setSystemTime(localStart + 70_000);
    await expect(sessions.exchange(unopened.token, base)).rejects.toThrow("Invalid preview token");
  } finally {
    setSystemTime();
  }
  const mint = (grant: string) =>
    sessions.mint(
      id,
      "web",
      base,
      server.keyId,
      false,
      { mode: "embedded", parentOrigin: "https://parent.example" },
      grant,
    );
  const invite = await mint(longId.toUpperCase());
  const active = await sessions.exchange((await mint(longId)).token, base);
  const other = await mint(short.id);
  sessions.closeGrant(longId);
  await expect(sessions.exchange(invite.token, base)).rejects.toThrow("Invalid preview token");
  await expect(sessions.lookup(active.secret, base)).rejects.toThrow("Invalid preview session");
  if (!active.embedded) throw new Error("Missing embedded reference");
  await expect(sessions.embedded(active.embedded, base)).rejects.toThrow("Invalid embedded view");
  expect((await sessions.exchange(other.token, base)).session.grantId).toBe(short.id);
  const open = () => post("/previews/web", { grantId: longId, session: { mode: "top_level" } });
  const link = (await (await open()).json()) as { url: string; expires_at: string };
  expect(link.expires_at).toBe(deadline.toISOString());
  const view = await server.app.request(link.url);
  expect(view.status).toBe(303);
  const header = view.headers.get("set-cookie") ?? "";
  expect(Number(header.match(/Max-Age=(\d+)/)?.[1])).toBeGreaterThanOrEqual(
    Math.floor((deadline.getTime() - Date.now()) / 1000),
  );
  const headers = { cookie: header.split(";")[0] ?? "" };
  const unused = (await (await open()).json()) as { url: string };
  try {
    setSystemTime(deadline.getTime() - 1000);
    expect((await server.app.request(check, { headers })).status).toBe(204);
    expect((await server.app.request(unused.url)).status).toBe(303);
    expect((await server.app.request(unused.url)).status).toBe(401);
    const late = (await (await open()).json()) as { url: string };
    setSystemTime(deadline);
    expect((await server.app.request(check, { headers })).status).toBe(401);
    expect((await server.app.request(late.url)).status).toBe(401);
  } finally {
    setSystemTime();
  }

  const durable = await server.store.previewGrants.get(longId);
  if (!durable) throw new Error("Missing durable grant");
  const issued = issueMachineKey("preview-test");
  const otherKey = issued.id;
  await server.store.insertMachineKey({
    ...owner.key,
    id: otherKey,
    scopes: ["previews:open"],
    secretDigest: issued.secretDigest,
  });
  const sibling = randomUUID();
  await server.store.previewGrants.create({ ...durable, id: sibling, keyId: otherKey });
  const retained = () => server.store.previewGrants.activeIds([longId, sibling], new Date());
  expect((await retained()).sort()).toEqual([longId, sibling].sort());
  await server.store.updatePrincipal(owner.principal.id, owner.principal.scopes, ["*"]);
  expect(await retained()).toEqual([]);
  await server.store.updatePrincipal(owner.principal.id, ["admin"], ["*"]);
  expect((await retained()).sort()).toEqual([longId, sibling].sort());
  await server.store.updatePrincipal(owner.principal.id, [...owner.principal.scopes, "previews:open"], ["*"]);
  await server.store.revokeMachineKey(otherKey, new Date());
  expect(await retained()).toEqual([longId]);

  await checkFrameLimits(server, id, base, longId, short.id);
});

async function checkFrameLimits(
  server: Awaited<ReturnType<typeof createTestServer>>,
  id: string,
  base: string,
  longId: string,
  shortId: string,
) {
  const shared = new PreviewSessions(server.store, server.service, 2);
  const connect = async (grant: string) => {
    const link = await shared.mint(id, "web", base, server.keyId, false, { mode: "top_level" }, grant);
    return shared.exchange(link.token, base);
  };
  const old = await connect(shortId);
  const current = await connect(longId);
  await shared.frameToken(old.session, old.secret, "old");
  const allocate = () => shared.frameToken(current.session, current.secret, "new");
  const initialChecks = spyOn(server.store.previewGrants, "activeIds");
  const now = Date.now();
  try {
    setSystemTime(now);
    await expect(allocate()).rejects.toThrow("frame limit");
    await expect(allocate()).rejects.toThrow("frame limit");
    expect(initialChecks).toHaveBeenCalledTimes(1);
  } finally {
    initialChecks.mockRestore();
    setSystemTime();
  }

  const limited = new PreviewSessions(server.store, server.service, 1);
  const issue = () => limited.mint(id, "web", base, server.keyId, false, { mode: "top_level" }, longId);
  const initialLink = await limited.mint(id, "web", base, server.keyId, false, { mode: "top_level" }, shortId);
  const initial = await limited.exchange(initialLink.token, base);
  await limited.frameToken(initial.session, initial.secret, "first");
  await server.store.previewGrants.revoke(shortId, new Date());
  const scans = spyOn(server.store.previewGrants, "activeIds");
  try {
    setSystemTime(now + 1001);
    const [first, second] = await Promise.all([allocate(), allocate()]);
    expect(first).toBe(second);
    expect(scans).toHaveBeenCalledTimes(1);
    expect(scans.mock.calls[0]?.[0]).toEqual([shortId]);
    const full = new PreviewSessions(server.store, server.service);
    const link = await full.mint(id, "web", base, server.keyId, false, { mode: "top_level" }, longId);
    const client = await full.exchange(link.token, base);
    for (let i = 0; i < 128; i++) await full.frameToken(client.session, client.secret, String(i));
    await expect(full.frameToken(client.session, client.secret, "overflow")).rejects.toThrow("frame limit");
    expect(scans).toHaveBeenCalledTimes(1);
  } finally {
    setSystemTime();
    scans.mockRestore();
  }
  const attempts = await Promise.allSettled([issue(), issue()]);
  expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(1);
  await expect(issue()).rejects.toThrow("Preview session limit reached");
  const issuedLink = attempts.find((attempt) => attempt.status === "fulfilled");
  if (issuedLink?.status !== "fulfilled") throw new Error("Missing replacement grant");
  const replacement = await limited.exchange(issuedLink.value.token, base);
  await limited.frameToken(replacement.session, replacement.secret, "second");
  await expect(limited.frameToken(replacement.session, replacement.secret, "extra")).rejects.toThrow("frame limit");
  await server.store.transition(id, { from: ["ready"], to: "failed", at: new Date() });
  await expect(issue()).rejects.toThrow("Workspace preview is not active");
}
