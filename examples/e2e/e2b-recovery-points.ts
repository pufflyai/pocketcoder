// Live check: a Rivet/Pi conversation's files survive the loss of its E2B VM. The new VM starts
// from the session's last completed turn, not from later unsaved edits, and the saved archive
// holds no model credential. See e2b-live-fixture.ts for the host it needs. Pass --worker-loss
// to lose the VM's whole worker instead (multi-worker installs, deploy/e2b-kubernetes).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { e2bLiveFixture } from "./e2b-live-fixture";
import { waitFor } from "./local-process";

const live = await e2bLiveFixture();
const evidence: Record<string, unknown> = {};
const lines = (text: string) => text.trim().split("\n");
const workerLoss = process.argv.includes("--worker-loss");

try {
  const template = await live.rivetTemplate();
  const { keyFile, principalsFile } = await live.consumerPrincipals(template.name);
  const controller = await live.startController(template.directory, { POCKETCODER_PRINCIPALS_FILE: principalsFile });
  const { api, consumer, completed } = await live.managedClient(controller.baseUrl, keyFile);
  const vmIds = async () => (await live.vms()).map((vm) => vm.sandboxId);

  // Turn one remembers a token; turn two writes a file. Both complete and save the session.
  const a = await consumer.startSession("chat", "alice", randomUUID(), "team-1");
  const token = `pocketcoder-doctor-${randomUUID()}`;
  await completed(a.sessionId, `Reply with exactly this diagnostic token: ${token}`, "token turn");
  const saved = `line-${randomUUID()}`;
  await completed(a.sessionId, `Append ${saved} to ledger.txt after 1 seconds`, "saved turn");
  const [vm] = await vmIds();
  const ledger = `/workspace/${a.sessionId}/ledger.txt`;
  assert.deepEqual(lines(await live.readFile(vm as string, ledger)), [saved]);

  // An edit no turn completed is not part of any recovery point.
  await live.exec(vm as string, `echo unsaved >> ${ledger}`);
  const archives = await live.recoveryArchives();
  assert.ok(archives.length > 0, "completed turns saved recovery points");
  const secrets = live.secrets();
  assert.ok(secrets.length > 1, "the agent used a leased model credential");
  for (const archive of archives) {
    const text = archive.toString("latin1");
    for (const secret of secrets) assert.ok(!text.includes(secret), "a recovery archive holds a credential");
  }
  evidence.saved = { vm, archives: archives.length, credentialsChecked: secrets.length };

  // The VM is lost. The next turn runs on a new VM that starts from the saved turn. With
  // --worker-loss, the operator takes the VM's whole worker offline instead of the check killing it.
  if (workerLoss) console.log(JSON.stringify({ waiting: "stop this VM's worker and delete its Node", vm }));
  else await live.kill(vm as string);
  await waitFor(() => live.gone(vm as string), workerLoss ? 1_800_000 : 60_000, "VM loss");
  const repeated = await completed(a.sessionId, "Repeat the earlier diagnostic token.", "turn on new VM");
  assert.equal(repeated.finalResponse, token, "the new VM's agent has the completed history");
  const [next] = await vmIds();
  assert.ok(next && next !== vm, "the turn ran on new compute");
  assert.deepEqual(lines(await live.readFile(next, ledger)), [saved], "the new VM has the saved files only");

  // The restored directory is the session's working directory from now on.
  const later = `line-${randomUUID()}`;
  await completed(a.sessionId, `Append ${later} to ledger.txt after 1 seconds`, "turn after restore");
  assert.deepEqual(lines(await live.readFile(next, ledger)), [saved, later]);
  evidence.restored = { vm: next, repeated: repeated.finalResponse, ledger: [saved, later] };

  const history = await api.sessions.conversation(a.sessionId);
  evidence.history = history.requests.map((request) => request.outcome);
  await consumer.close("user", a.sessionId);
  await waitFor(async () => (await live.vms()).length === 0, 180_000, "VM cleanup");
  console.log(JSON.stringify({ revision: await live.revision(), template: template.alias, ...evidence }, null, 2));
} finally {
  await live.close();
}
