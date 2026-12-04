// Live check: purging a session removes every VM it used, old and replacement, with its saved
// files and history. A sibling chat on the shared VM moves to new compute and keeps its own
// history. See e2b-live-fixture.ts for the host it needs.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PocketCoderError } from "@pstdio/pocketcoder-sdk";
import { e2bLiveFixture } from "./e2b-live-fixture";
import { waitFor } from "./local-process";

const live = await e2bLiveFixture();
const evidence: Record<string, unknown> = {};
const token = () => `pocketcoder-doctor-${randomUUID()}`;

try {
  const template = await live.rivetTemplate();
  const { keyFile, principalsFile } = await live.consumerPrincipals(template.name);
  const controller = await live.startController(template.directory, { POCKETCODER_PRINCIPALS_FILE: principalsFile });
  const { api, consumer, completed } = await live.managedClient(controller.baseUrl, keyFile);
  const vmIds = async () => (await live.vms()).map((vm) => vm.sandboxId);

  // Generation 1 saves a turn. Its VM is lost and generation 2 restores it on a new VM.
  const a = await consumer.startSession("chat", "alice", randomUUID(), "team-1");
  const tokenA = token();
  await completed(a.sessionId, `Reply with exactly this diagnostic token: ${tokenA}`, "A turn");
  const [first] = await vmIds();
  await live.kill(first as string);
  await waitFor(() => live.gone(first as string), 60_000, "VM loss");
  await completed(a.sessionId, "Repeat the earlier diagnostic token.", "A turn on new VM");
  const [second] = await vmIds();
  assert.ok(second && second !== first, "A restored on new compute");

  // A sibling chat joins A's VM.
  const b = await consumer.startSession("chat", "alice", randomUUID(), "team-1");
  const tokenB = token();
  await completed(b.sessionId, `Reply with exactly this diagnostic token: ${tokenB}`, "B turn");
  assert.deepEqual(await vmIds(), [second], "B shares A's VM");

  // Purge A. A retry after a lost reply returns the same receipt.
  const accepted = await api.sessions.purge(a.sessionId);
  const ids = (r: typeof accepted) => r.workspaces.map((workspace) => workspace.workspaceId).sort();
  const retried = await api.sessions.purge(a.sessionId);
  assert.deepEqual([retried.acceptedAt, ids(retried)], [accepted.acceptedAt, ids(accepted)]);
  let receipt = accepted;
  await waitFor(
    async () => {
      receipt = await api.sessions.purge(a.sessionId);
      return receipt.state === "completed";
    },
    300_000,
    "purge",
  );
  assert.equal(receipt.acceptedAt, accepted.acceptedAt);
  assert.equal(receipt.workspaces.length, 2, "the receipt names both generations' workspaces");
  assert.ok(receipt.workspaces.every((workspace) => workspace.purgedAt));
  assert.ok((await live.gone(first as string)) && (await live.gone(second)), "both VMs are gone");
  // A's two saved turns are gone; B's one saved turn stays.
  assert.equal((await live.recoveryArchives()).length, 1, "only the sibling's saved files remain");
  assert.deepEqual((await api.sessions.history(a.sessionId)).records, [], "A's history is gone");
  const resumed = await api.sessions.resume(a.sessionId).catch((error: unknown) => error);
  assert.ok(resumed instanceof PocketCoderError && resumed.code === "session.closed", "A cannot come back");
  evidence.purge = { vms: [first, second], receipt };

  // B was drained off the purged VM and continues on new compute with its history.
  assert.equal((await api.sessions.get(b.sessionId)).state, "suspended", "B left the purged VM");
  const repeated = await completed(b.sessionId, "Repeat the earlier diagnostic token.", "B turn on new VM");
  assert.equal(repeated.finalResponse, tokenB);
  const [third] = await vmIds();
  assert.ok(third && third !== second, "B moved to new compute");
  evidence.sibling = { vm: third, repeated: repeated.finalResponse };

  await consumer.close("user", b.sessionId);
  await waitFor(async () => (await vmIds()).length === 0, 180_000, "VM cleanup");
  console.log(JSON.stringify({ revision: await live.revision(), template: template.alias, ...evidence }, null, 2));
} finally {
  await live.close();
}
