// Live check: a Rivet/Pi conversation keeps its identity, context and request outcomes across
// controller restarts while its E2B VM stays alive. See e2b-live-fixture.ts for the host it needs.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PocketCoderError } from "@pstdio/pocketcoder-sdk";
import { PI_INTERRUPT_PROMPT } from "../harnesses/pi/fake-gateway";
import { e2bLiveFixture } from "./e2b-live-fixture";
import { flag, waitFor } from "./local-process";

const cancelRepeats = process.argv.includes("--cancel-repeats") ? Number(flag("--cancel-repeats")) : 1;
assert.ok(Number.isSafeInteger(cancelRepeats) && cancelRepeats > 0, "Pass a positive integer to --cancel-repeats.");
const live = await e2bLiveFixture();
let failed = true;
const evidence: Record<string, unknown> = {};
const token = () => `pocketcoder-doctor-${randomUUID()}`;
const ask = (value: string) => `Reply with exactly this diagnostic token: ${value}`;
const REPEAT = "Repeat the earlier diagnostic token.";

try {
  const template = await live.rivetTemplate();
  const { keyFile, principalsFile } = await live.consumerPrincipals(template.name);
  const controller = await live.startController(template.directory, { POCKETCODER_PRINCIPALS_FILE: principalsFile });
  const { api, consumer, settled, completed } = await live.managedClient(controller.baseUrl, keyFile);
  const vmIds = async () => (await live.vms()).map((vm) => vm.sandboxId);

  // A completed turn, then a controller restart with the VM alive. The next turn has the context.
  const a = await consumer.startSession("chat", "alice", randomUUID(), "team-1");
  const first = token();
  await completed(a.sessionId, ask(first), "first turn");
  const [vm] = await vmIds();
  await controller.restart();
  const repeated = await completed(a.sessionId, REPEAT, "turn after restart");
  assert.equal(repeated.finalResponse, first, "the next turn uses the existing conversation");
  assert.deepEqual(await vmIds(), [vm], "the restart kept the VM");
  evidence.restartWithLiveVm = { vm, repeated: repeated.finalResponse };

  // A client that lost its receipt retries the same request ID and gets the same turn.
  const retryId = randomUUID();
  const second = token();
  const accepted = await consumer.ask("user", a.sessionId, ask(second), { requestId: retryId });
  const retried = await consumer.ask("user", a.sessionId, ask(second), { requestId: retryId });
  assert.equal(retried.turnId, accepted.turnId, "a retried request ID returns the accepted turn");
  const conflict = await consumer
    .ask("user", a.sessionId, "A different message", { requestId: retryId })
    .catch((e) => e);
  assert.ok(conflict instanceof PocketCoderError && conflict.status === 409, `conflict: ${conflict}`);
  assert.equal((await settled(a.sessionId, retryId, "retried request")).finalResponse, second);
  evidence.retry = { sameTurn: true, conflict: conflict.code };

  // A side-effecting command is running when the controller restarts. The request settles once,
  // and retrying it after the restart does not run the command again.
  const line = `line-${randomUUID()}`;
  const appendId = randomUUID();
  const append = `Append ${line} to ledger.txt after 20 seconds`;
  await consumer.ask("user", a.sessionId, append, { requestId: appendId });
  await waitFor(async () => (await api.requests.get(a.sessionId, appendId)).state === "running", 120_000, "append");
  await controller.restart();
  const appended = await settled(a.sessionId, appendId, "append across restart");
  const again = await consumer.ask("user", a.sessionId, append, { requestId: appendId });
  assert.equal(again.turnId, appended.turnId);
  assert.equal((await settled(a.sessionId, appendId, "append retry")).outcome, appended.outcome);
  const ledger = (await live.readFile(vm as string, `/workspace/${a.sessionId}/ledger.txt`)).trim().split("\n");
  assert.deepEqual(ledger, [line], "the command ran exactly once");
  const asked = live.modelRequests.filter((body) => JSON.stringify(body).includes(`echo ${line}`)).length;
  evidence.sideEffect = { outcome: appended.outcome, ledgerLines: ledger.length, modelRoundsAfterCommand: asked };

  // Wait for Pi to reach the held model request so cancel exercises a live stream.
  for (let cycle = 1; cycle <= cancelRepeats; cycle++) {
    const modelCalls = live.modelRequests.length;
    const busy = await consumer.ask("user", a.sessionId, PI_INTERRUPT_PROMPT);
    await waitFor(async () => live.modelRequests.length > modelCalls, 120_000, "held model stream");
    const next = await consumer.ask("user", a.sessionId, REPEAT);
    await api.requests.cancel(a.sessionId, busy.requestId);
    assert.equal((await settled(a.sessionId, busy.requestId, "canceled turn")).outcome, "canceled");
    const afterCancel = await settled(a.sessionId, next.requestId, "turn after cancel");
    assert.equal(afterCancel.outcome, "completed");
    assert.equal(afterCancel.finalResponse, second, "a fresh agent process sees the completed history");
    assert.deepEqual(await vmIds(), [vm]);
    console.log(`Cancel cycle ${cycle}/${cancelRepeats} passed`);
  }
  evidence.afterCancel = { repeats: cancelRepeats };

  const history = await api.sessions.conversation(a.sessionId);
  evidence.history = history.requests.map((request) => request.outcome);
  await consumer.close("user", a.sessionId);
  await waitFor(async () => (await live.vms()).length === 0, 180_000, "VM cleanup");
  console.log(JSON.stringify({ revision: await live.revision(), template: template.alias, ...evidence }, null, 2));
  failed = false;
} finally {
  await live.close({ keepVms: failed && process.argv.includes("--keep-failed-vms") });
}
