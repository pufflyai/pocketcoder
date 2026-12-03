// Live check: a profile's warm period (idleSeconds) releases an idle chat's E2B VM. Another
// owner then uses the freed capacity, and the first chat continues on new compute with its
// history, files and attachment. It samples guest CPU and memory with one and five warm chats
// and prints a timestamped mark at each step, so host samples taken on the workers can be
// matched to it. See e2b-live-fixture.ts for the host it needs.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Sandbox } from "e2b";
import { e2bLiveFixture } from "./e2b-live-fixture";
import { waitFor } from "./local-process";

const IDLE_SECONDS = 60;
const QUIET_MS = 30_000;
const live = await e2bLiveFixture();
const evidence: Record<string, unknown> = {};
const lines = (text: string) => text.trim().split("\n");
const mark = (step: string) => console.log(JSON.stringify({ mark: step, at: new Date().toISOString() }));

async function timed<T>(call: () => Promise<T>) {
  const started = Date.now();
  const result = await call();
  return { result, ms: Date.now() - started };
}

// Whole-VM CPU use over five seconds and memory in use, as the guest kernel sees them.
async function guestSample(sandboxId: string) {
  const vm = await Sandbox.connect(sandboxId, live.connection);
  const script = "head -1 /proc/stat; sleep 5; head -1 /proc/stat; grep -E '^Mem(Total|Available):' /proc/meminfo";
  const [before, after, total, available] = lines((await vm.commands.run(script, { user: "root" })).stdout);
  const ticks = (line = "") => line.split(/\s+/).slice(1).map(Number);
  const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
  const [a, b] = [ticks(before), ticks(after)];
  const busy = sum(b) - sum(a) - ((b[3] ?? 0) + (b[4] ?? 0) - (a[3] ?? 0) - (a[4] ?? 0));
  const kib = (line = "") => Number(line.split(/\s+/)[1]);
  return {
    cpuPercent: Math.round((1000 * busy) / (sum(b) - sum(a))) / 10,
    memUsedMiB: Math.round((kib(total) - kib(available)) / 1024),
  };
}

try {
  const template = await live.rivetTemplate();
  const { keyFile, principalsFile } = await live.consumerPrincipals(template.name, ["consumer"], false, {
    idleSeconds: IDLE_SECONDS,
    limits: { workspacesPerOwner: 1, sessionsPerWorkspace: 5 },
  });
  const controller = await live.startController(template.directory, { POCKETCODER_PRINCIPALS_FILE: principalsFile });
  const { api, consumer, completed, settled } = await live.managedClient(controller.baseUrl, keyFile);
  const vmIds = async () => (await live.vms()).map((vm) => vm.sandboxId);
  mark("no chats");
  await Bun.sleep(QUIET_MS);

  // The first chat remembers a token, edits a file and reads an attachment.
  const first = await consumer.startSession("chat", "alice", randomUUID(), "team-1");
  const id = first.sessionId;
  const token = `pocketcoder-doctor-${randomUUID()}`;
  await completed(id, `Reply with exactly this diagnostic token: ${token}`, "token turn");
  const saved = `line-${randomUUID()}`;
  const code = `brief-${randomUUID()}`;
  const brief = await consumer.attach("user", id, {
    inputId: randomUUID(),
    name: "brief.txt",
    mediaType: "text/plain",
    bytes: new TextEncoder().encode(code),
  });
  const withFile = await consumer.ask("user", id, `Append ${saved} to ledger.txt after 1 seconds`, {
    attachments: [brief.inputId],
  });
  assert.equal((await settled(id, withFile.requestId, "file turn")).outcome, "completed");
  const [vm] = await vmIds();
  const ledger = `/workspace/${id}/ledger.txt`;
  assert.deepEqual(lines(await live.readFile(vm as string, ledger)), [saved]);
  // The turn's inputs leave the VM when it ends, so check that the agent was given the file.
  const mentions = () => live.modelRequests.filter((body) => JSON.stringify(body).includes("brief.txt")).length;
  const seen = mentions();
  assert.ok(
    seen > 0,
    `the agent got the attachment: ${JSON.stringify(live.modelRequests.at(-1)?.messages?.at(-1)).slice(0, 600)}`,
  );

  // A gap shorter than the warm period keeps the VM. A warm turn sets the latency baseline.
  mark("one chat");
  await Bun.sleep(QUIET_MS);
  const oneChat = await guestSample(vm as string);
  const warm = await timed(() => completed(id, "Repeat the earlier diagnostic token.", "warm turn"));
  assert.equal(warm.result.finalResponse, token);
  assert.deepEqual(await vmIds(), [vm], "a short gap keeps the VM");

  // Four more chats share the VM.
  const others = [];
  for (let i = 0; i < 4; i++) {
    const other = await consumer.startSession("chat", "alice", randomUUID(), "team-1");
    await completed(
      other.sessionId,
      `Reply with exactly this diagnostic token: pocketcoder-doctor-${randomUUID()}`,
      "chat",
    );
    others.push(other.sessionId);
  }
  assert.deepEqual(await vmIds(), [vm], "five chats share one VM");
  const lastActivity = Date.now();
  mark("five chats");
  await Bun.sleep(QUIET_MS);
  const fiveChats = await guestSample(vm as string);
  evidence.guest = { oneChat, fiveChats };

  // Past the warm period the VM is released and every chat on it waits for new work.
  await waitFor(() => live.gone(vm as string), (IDLE_SECONDS + 120) * 1000, "idle release");
  const releasedAfterMs = Date.now() - lastActivity;
  mark("released");
  for (const sessionId of [id, ...others]) {
    const session = await api.sessions.get(sessionId);
    assert.deepEqual([session.state, session.reasonCode], ["suspended", "workspace_idle"], sessionId);
  }
  assert.deepEqual(await vmIds(), [], "no VM runs after the release");
  evidence.release = { vm, idleSeconds: IDLE_SECONDS, releasedAfterMs };
  await Bun.sleep(QUIET_MS);

  // Another owner takes the freed capacity.
  const bob = await consumer.startSession("chat", "bob", randomUUID(), "team-1");
  await completed(bob.sessionId, `Reply with exactly this diagnostic token: pocketcoder-doctor-${randomUUID()}`, "bob");
  const [bobVm] = await vmIds();
  assert.ok(bobVm && bobVm !== vm, "bob runs on new compute");
  await consumer.close("user", bob.sessionId);
  await waitFor(async () => (await vmIds()).length === 0, 180_000, "bob's VM cleanup");
  evidence.otherOwner = { vm: bobVm };
  mark("other owner done");

  // The first chat continues on new compute with the same ID, history, file and attachment.
  const resumed = await timed(() => completed(id, "Repeat the earlier diagnostic token.", "resumed turn"));
  assert.equal(resumed.result.finalResponse, token, "the resumed chat has its history");
  const [next] = await vmIds();
  assert.ok(next && next !== vm && next !== bobVm, "the resumed chat runs on new compute");
  assert.deepEqual(lines(await live.readFile(next, ledger)), [saved], "the resumed chat has its file");
  assert.equal((await api.files.get(id, brief.inputId)).state, "ready", "the attachment is kept");
  const again = await consumer.ask("user", id, `Append ${saved}-2 to ledger.txt after 1 seconds`, {
    attachments: [brief.inputId],
  });
  assert.equal((await settled(id, again.requestId, "attachment after resume")).outcome, "completed");
  assert.ok(mentions() > seen, "the resumed chat can use its attachment");
  evidence.resume = { vm: next, warmTurnMs: warm.ms, resumedTurnMs: resumed.ms };
  mark("resumed");

  for (const sessionId of [id, ...others]) await consumer.close("user", sessionId);
  await waitFor(async () => (await vmIds()).length === 0, 180_000, "VM cleanup");
  console.log(JSON.stringify({ revision: await live.revision(), template: template.alias, ...evidence }, null, 2));
} finally {
  await live.close();
}
