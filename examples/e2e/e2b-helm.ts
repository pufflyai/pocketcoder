// Live check for the supported Kubernetes install (PC-207): the Helm chart runs the controller
// in the same cluster as a self-hosted E2B installation (deploy/e2b-kubernetes). Sessions land
// on both workers. A session keeps its history, files and attachment after its whole worker is
// lost, and after the controller pod is recreated on its retained volume. VMs reach only the
// agent port. Run it on a host with the e2b-live-fixture.ts setup, plus kubectl and helm for
// the cluster:
//   bun run example:e2e:e2b-helm --image <Rivet image@sha256> --controller-image <image@sha256> \
//     --agent-cluster-ip 10.43.200.81 --worker-cidrs 10.42.3.0/31,10.42.5.0/31 \
//     --node-selector e2b.dev/role=control
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Sandbox } from "e2b";
import { consumerKey, e2bAdmin, forwardController, installChart, kubectl, NAMESPACE } from "./e2b-helm-install";
import { e2bLiveFixture } from "./e2b-live-fixture";
import { command, flag, waitFor } from "./local-process";

// The controller runs in the cluster, so it reaches the model lease issuer on the host address.
const live = await e2bLiveFixture({ issuerOnHost: true });
const evidence: Record<string, unknown> = {};
const lines = (text: string) => text.trim().split("\n");
const [selectorKey, selectorValue] = (flag("--node-selector") ?? "").split("=");
const agentClusterIP = flag("--agent-cluster-ip") as string;
let forward: Awaited<ReturnType<typeof forwardController>> | undefined;

try {
  const template = await live.rivetTemplate();
  await installChart(live, `${template.directory}/rivet-pi.json`, {
    controllerImage: flag("--controller-image") as string,
    agentClusterIP,
    workerCidrs: (flag("--worker-cidrs") ?? "").split(","),
    nodeSelector: selectorKey && selectorValue ? { [selectorKey]: selectorValue } : {},
    names: ["alice", "bob"],
  });
  forward = await forwardController();
  const admin = await e2bAdmin();
  const workers = await admin.nodes();
  evidence.install = { workers, controller: (await fetch(`${forward.baseUrl}/readyz`)).status };
  const alice = await live.managedClient(forward.baseUrl, await consumerKey(live, "alice"));
  const bob = await live.managedClient(forward.baseUrl, await consumerKey(live, "bob"));
  const vmIds = async () => (await live.vms()).map((vm) => vm.sandboxId);

  // Alice's chat remembers a token, reads an attachment and saves a file.
  const a = (await alice.consumer.startSession("chat", "alice", randomUUID(), "team-1")).sessionId;
  const token = `pocketcoder-doctor-${randomUUID()}`;
  await alice.completed(a, `Reply with exactly this diagnostic token: ${token}`, "token turn");
  const brief = await alice.consumer.attach("user", a, {
    inputId: randomUUID(),
    name: "brief.txt",
    mediaType: "text/plain",
    bytes: new TextEncoder().encode(`brief-${randomUUID()}`),
  });
  const saved = `line-${randomUUID()}`;
  const withFile = await alice.consumer.ask("user", a, `Append ${saved} to ledger.txt after 1 seconds`, {
    attachments: [brief.inputId],
  });
  assert.equal((await alice.settled(a, withFile.requestId, "attachment turn")).outcome, "completed");
  const mentions = () => live.modelRequests.filter((body) => JSON.stringify(body).includes("brief.txt")).length;
  const seen = mentions();
  assert.ok(seen > 0, "the agent got the attachment");
  const [vmA] = await vmIds();
  const ledger = `/workspace/${a}/ledger.txt`;
  assert.deepEqual(lines(await live.readFile(vmA as string, ledger)), [saved]);

  // Bob's chat needs its own VM. E2B places it; the check reports both workers.
  const b = (await bob.consumer.startSession("chat", "bob", randomUUID(), "team-2")).sessionId;
  await bob.completed(b, `Reply with exactly this diagnostic token: ${token}-bob`, "bob turn");
  const vmB = (await vmIds()).find((id) => id !== vmA) as string;
  const placement = { [vmA as string]: await admin.workerOf(vmA as string), [vmB]: await admin.workerOf(vmB) };
  assert.notEqual(placement[vmA as string], placement[vmB], `the VMs ran on two workers: ${JSON.stringify(placement)}`);
  evidence.placement = placement;

  // VMs reach the agent listener and nothing else on the private network.
  const vm = await Sandbox.connect(vmA as string, live.connection);
  const probe = async (url: string) =>
    (await vm.commands.run(`curl -s -m 5 -o /dev/null -w '%{http_code}' ${url} || true`, { user: "root" })).stdout;
  const controllerPod = await kubectl([
    "-n",
    NAMESPACE,
    "get",
    "pod",
    "-l",
    "app.kubernetes.io/name=pocketcoder-server",
    "-o",
    "jsonpath={.items[0].status.podIP}",
  ]);
  const isolation = {
    agent: await probe(`http://${agentClusterIP}:7081/`),
    e2bApi: await probe(`${process.env.POCKETCODER_E2B_API_URL}/health`),
    controllerPod: await probe(`http://${controllerPod.stdout}:7080/readyz`),
  };
  assert.notEqual(isolation.agent, "000", "the VM reaches the agent listener");
  assert.equal(isolation.e2bApi, "000", "the VM cannot reach the E2B API");
  assert.equal(isolation.controllerPod, "000", "the VM cannot reach the controller's own port");
  evidence.isolation = isolation;

  // The operator takes Alice's worker offline: stop its machine and delete its Node.
  console.log(
    JSON.stringify({ waiting: "stop this worker's machine and delete its Node", worker: placement[vmA as string] }),
  );
  await waitFor(() => live.gone(vmA as string), 1_800_000, "worker loss");
  const repeated = await alice.completed(a, "Repeat the earlier diagnostic token.", "turn after worker loss");
  assert.equal(repeated.finalResponse, token, "the session kept its history");
  const next = (await vmIds()).find((id) => id !== vmB && id !== vmA) as string;
  assert.ok(next, "the session runs on a new VM");
  assert.deepEqual(lines(await live.readFile(next, ledger)), [saved], "the session kept its files");
  const again = await alice.consumer.ask("user", a, `Append ${saved}-2 to ledger.txt after 1 seconds`, {
    attachments: [brief.inputId],
  });
  assert.equal((await alice.settled(a, again.requestId, "attachment after worker loss")).outcome, "completed");
  assert.ok(mentions() > seen, "the session can still use its attachment");
  evidence.workerLoss = { lost: placement[vmA as string], vm: next, worker: await admin.workerOf(next) };

  await bob.consumer.close("user", b);

  // Recreate the controller pod. It starts on its retained volume with the same sessions.
  const before = (await alice.api.sessions.conversation(a)).requests.length;
  await kubectl(["-n", NAMESPACE, "delete", "pod", "-l", "app.kubernetes.io/name=pocketcoder-server", "--wait=true"]);
  await kubectl(["-n", NAMESPACE, "rollout", "status", "deployment/pocketcoder-server", "--timeout=300s"]);
  forward.close();
  forward = await forwardController();
  const restarted = await live.managedClient(forward.baseUrl, await consumerKey(live, "alice"));
  assert.equal((await restarted.api.sessions.conversation(a)).requests.length, before, "history survived");
  const after = await restarted.completed(a, "Repeat the earlier diagnostic token.", "turn after controller restart");
  assert.equal(after.finalResponse, token);
  evidence.controllerRecreated = { requests: before + 1, readyz: (await fetch(`${forward.baseUrl}/readyz`)).status };

  await restarted.consumer.close("user", a);
  await waitFor(async () => (await vmIds()).length === 0, 180_000, "VM cleanup");
  console.log(JSON.stringify({ revision: await live.revision(), template: template.alias, ...evidence }, null, 2));
} catch (error) {
  // The namespace is removed below, so keep what the controller logged.
  const logs = await kubectl(["-n", NAMESPACE, "logs", "deployment/pocketcoder-server", "-c", "server", "--tail=300"]);
  console.error(logs.stdout);
  throw error;
} finally {
  forward?.close();
  await command(["helm", "uninstall", "pc", "-n", NAMESPACE, "--wait"]).catch(() => {});
  await kubectl(["delete", "namespace", NAMESPACE, "--wait=true"]).catch(() => {});
  await live.close();
}
