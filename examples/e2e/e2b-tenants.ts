// Live check: two tenants share one E2B installation and one controller, but cannot reach each
// other's sessions. A replaced key stops working, and a lost VM's model leases are revoked when
// its session continues on new compute. Guests hold no long-lived credential. See
// e2b-live-fixture.ts for the host it needs.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { PocketCoderClient, PocketCoderError } from "@pstdio/pocketcoder-sdk";
import { e2bLiveFixture } from "./e2b-live-fixture";
import { waitFor } from "./local-process";

const live = await e2bLiveFixture();
const evidence: Record<string, unknown> = {};

async function status(call: () => Promise<unknown>) {
  try {
    await call();
    return 200;
  } catch (error) {
    if (error instanceof PocketCoderError) return error.status;
    throw error;
  }
}

try {
  const template = await live.rivetTemplate();
  const { keyFiles, principalsFile } = await live.consumerPrincipals(template.name, ["tenant-a", "tenant-b"], true);
  const controller = await live.startController(template.directory, { POCKETCODER_PRINCIPALS_FILE: principalsFile });
  const a = await live.managedClient(controller.baseUrl, keyFiles["tenant-a"] as string);
  const b = await live.managedClient(controller.baseUrl, keyFiles["tenant-b"] as string);

  // Both tenants use the same owner and profile names. Their sessions still never share a VM.
  const sessionA = await a.consumer.startSession("chat", "alice", randomUUID(), "team-1");
  const token = `pocketcoder-doctor-${randomUUID()}`;
  const first = await a.completed(sessionA.sessionId, `Reply with exactly this diagnostic token: ${token}`, "A turn");
  const [vmA] = (await live.vms()).map((vm) => vm.sandboxId);
  const sessionB = await b.consumer.startSession("chat", "alice", randomUUID(), "team-1");
  await b.completed(sessionB.sessionId, "Reply with exactly this diagnostic token: tenant-b", "B turn");
  const vms = (await live.vms()).map((vm) => vm.sandboxId);
  assert.equal(vms.length, 2, "each tenant got its own VM");

  // Tenant B cannot read or change anything of tenant A's session.
  const id = sessionA.sessionId;
  const denied = {
    get: await status(() => b.api.sessions.get(id)),
    conversation: await status(() => b.api.sessions.conversation(id)),
    history: await status(() => b.api.sessions.history(id)),
    request: await status(() => b.api.requests.get(id, first.requestId)),
    submit: await status(() => b.api.requests.submit(id, { requestId: randomUUID(), message: "hi", attachments: [] })),
    cancel: await status(() => b.api.requests.cancel(id, first.requestId)),
    resume: await status(() => b.api.sessions.resume(id)),
    close: await status(() => b.api.sessions.close(id)),
  };
  for (const [operation, code] of Object.entries(denied)) assert.equal(code, 404, `tenant B ${operation}`);
  const listed = await b.api.sessions.list();
  assert.ok(!JSON.stringify(listed).includes(id), "tenant B does not list tenant A's session");
  evidence.denied = denied;

  // No guest holds the E2B team key, a tenant or owner key, or the issuer's authority.
  const longLived = [
    live.connection.apiKey,
    controller.ownerKey,
    ...(await Promise.all(Object.values(keyFiles).map(async (file) => (await readFile(file, "utf8")).trim()))),
    live.lease.config.authorization.replace(/^Bearer /, ""),
  ];
  for (const vm of vms) {
    const files = (await live.guestFiles(vm)).toString("latin1");
    const own = vm === vmA ? sessionA.sessionId : sessionB.sessionId;
    assert.ok(files.includes(`workspace/${own}/`), `the capture of VM ${vm} holds its session directory`);
    for (const secret of longLived) assert.ok(!files.includes(secret), `VM ${vm} holds a long-lived credential`);
  }
  evidence.guests = { vms, credentialsChecked: longLived.length };

  // An owner replaces tenant A's key. The old key stops working at once; the new one works.
  const owner = new PocketCoderClient({ baseUrl: controller.baseUrl, apiKey: controller.ownerKey });
  const principal = (await owner.principals.list()).items.find((item) => item.name === "tenant-a");
  assert.ok(principal, "tenant A is a managed principal");
  const [oldKey] = (await owner.keys.list(principal.id)).items.filter((key) => !key.revoked_at);
  assert.ok(oldKey);
  const rotated = await owner.keys.rotate(principal.id, oldKey.id, { request_id: randomUUID() });
  await owner.keys.revoke(principal.id, oldKey.id);
  assert.equal(await status(() => a.api.sessions.get(id)), 401, "the replaced key fails");
  const rotatedFile = resolve(live.tempDir, "tenant-a-rotated.token");
  await writeFile(rotatedFile, rotated.token as string, { mode: 0o600 });
  const a2 = await live.managedClient(controller.baseUrl, rotatedFile);
  assert.equal(await status(() => a2.api.sessions.get(id)), 200, "the new key works");
  evidence.keyReplaced = { revoked: oldKey.id, replacement: rotated.key.id };

  // A's VM is lost. The session continues on new compute with a new generation, and the
  // controller revokes the old generation's model leases. Tenant B's leases keep working.
  const leasesOf = (sessionId: string) => live.lease.leases().filter((row) => row.sessionId === sessionId);
  const oldA = leasesOf(id);
  assert.ok(oldA.length > 0, "tenant A's agent used a leased credential");
  await live.kill(vmA as string);
  await waitFor(() => live.gone(vmA as string), 60_000, "VM loss");
  const repeated = await a2.completed(id, "Repeat the earlier diagnostic token.", "A turn on new VM");
  assert.equal(repeated.finalResponse, token, "the session continued with its history");
  const newA = leasesOf(id).filter((row) => !oldA.some((old) => old.credential === row.credential));
  assert.ok(newA.length > 0 && newA.every((row) => row.generation > Math.max(...oldA.map((old) => old.generation))));
  for (const row of oldA) assert.equal(await live.gatewayAccepts(row.credential), false, "an old lease still works");
  await b.completed(sessionB.sessionId, "Reply with exactly this diagnostic token: still-b", "B turn after A's loss");
  evidence.restore = {
    lostVm: vmA,
    oldGenerations: [...new Set(oldA.map((row) => row.generation))],
    newGenerations: [...new Set(newA.map((row) => row.generation))],
    oldLeasesRejected: oldA.length,
  };

  await a2.consumer.close("user", id);
  await b.consumer.close("user", sessionB.sessionId);
  await waitFor(async () => (await live.vms()).length === 0, 180_000, "VM cleanup");
  console.log(JSON.stringify({ revision: await live.revision(), template: template.alias, ...evidence }, null, 2));
} finally {
  await live.close();
}
