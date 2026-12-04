// Live check: CI jobs in E2B VMs check out a private Git repository at a pinned revision. Each
// job gets its own expiring Git credential through a credential slot; the controller keeps the
// issuer authority. Two jobs run at once: one at a passing revision, one at a failing one. Each
// reports the revision and refs it saw, keeps its exit code, and its credential stops working
// once its workspace ends. See e2b-ci-job.ts for the host and registry it needs.
//   bun run example:e2e:e2b-ci-source --image <Rivet image@sha256> --registry <registry/path>
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { executionSettled, parseWorkloadTemplate, WorkspaceResourceSchema } from "@pstdio/pocketcoder-contracts";
import { buildCiImage } from "./e2b-ci-image";
import { executionClient } from "./e2b-execution";
import { e2bLiveFixture } from "./e2b-live-fixture";
import { flag, waitFor } from "./local-process";
import { startPrivateGit } from "./private-git";

const SOURCE_POLICY = "git-source";
const ENDED = new Set(["succeeded", "failed", "canceled", "expired"]);
// The credential goes to Git through its environment, so it never shows in a process list.
const job = [
  "set -eu",
  `revision=$(bun -e 'process.stdout.write(JSON.parse(process.env.POCKETCODER_OPERATION_INPUT).revision)')`,
  "git init -q /tmp/src && cd /tmp/src",
  `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraHeader GIT_CONFIG_VALUE_0="Authorization: Bearer $(cat "$GIT_BEARER_FILE")" git fetch -q --update-head-ok "$REPO_URL" '+refs/heads/*:refs/heads/*' '+refs/tags/*:refs/tags/*'`,
  `git checkout -q --detach "$revision"`,
  "{ git rev-parse HEAD; git for-each-ref --format='%(refname)'; } > /outputs/report.txt",
  "sh test.sh >> /outputs/report.txt 2>&1",
].join("\n");

const live = await e2bLiveFixture();
const git = await startPrivateGit(resolve(live.tempDir, "git"), live.lease.accepts);

try {
  const ci = await buildCiImage(resolve(live.tempDir, "ci-image"), `${flag("--registry")}/pocketcoder-ci`);
  const manifest = await Bun.file(resolve(import.meta.dir, "../workloads/finite-process.json")).json();
  manifest.metadata.name = "ci-source";
  manifest.spec.image = ci.image;
  manifest.spec.runtime = ci.runtime;
  manifest.spec.adapters.main = {
    kind: "process",
    digest: ci.adapterDigest,
    protocol: "pocketcoder.process/v1",
    command: ["sh", "-c", job],
    env: {
      HOME: "/tmp",
      REPO_URL: git.url(process.env.POCKETCODER_E2B_HOST_IP as string),
      GIT_BEARER_FILE: "credentialSlot:git",
    },
  };
  manifest.spec.credentialSlots.git = {
    policyRef: SOURCE_POLICY,
    policyVersion: "1",
    binding: "fixed-scope",
    delivery: "workspace-expiring-file",
    maxLeaseSeconds: 600,
  };
  manifest.spec.operations.run.inputSchema = {
    type: "object",
    properties: { revision: { type: "string" } },
    required: ["revision"],
    additionalProperties: false,
  };
  manifest.spec.network = { mode: "unrestricted" };
  manifest.spec.resources = { cpu: "1", memory: "512Mi" };
  manifest.spec.lifecycle = {
    timeouts: { start: "2m", idle: "10m", maxAge: "10m", disconnectGrace: "30s", terminateGrace: "2s" },
  };
  const { directory } = await live.e2bTemplate(parseWorkloadTemplate(manifest).manifest);
  // Each job's output folder waits in controller storage until the controller publishes it.
  const controller = await live.startController(directory, {
    POCKETCODER_STORAGE_BACKEND: "filesystem",
    POCKETCODER_WORKSPACE_DATA_DIR: resolve(live.tempDir, "workspaces"),
    POCKETCODER_CHECKPOINT_DIR: resolve(live.tempDir, "checkpoints"),
  });
  const client = executionClient(controller.baseUrl, controller.ownerKey);
  // Only the controller holds the issuer; each workspace gets its own expiring Git lease from it.
  await client.request(`/v1/secrets/${SOURCE_POLICY}`, "PUT", { type: "runtime-issuer", value: live.lease.config });

  async function run(revision: string) {
    const workspace = WorkspaceResourceSchema.parse(
      await client.request("/v1/workspaces", "POST", { external_id: randomUUID(), template: { name: "ci-source" } }),
    );
    const read = async () => WorkspaceResourceSchema.parse(await client.request(`/v1/workspaces/${workspace.id}`));
    await waitFor(async () => (await read()).state === "ready", 300_000, `${revision} ready`);
    const { record } = await client.start(workspace.id, { revision });
    await waitFor(async () => executionSettled(await record()), 300_000, `${revision} settled`);
    await waitFor(async () => ENDED.has((await read()).state), 300_000, `${revision} ended`);
    const outcome = await client.result(workspace.id, record, "outputs/report.txt");
    const [head, ...rest] = (outcome.artifact ?? "").trim().split("\n");
    return { ...outcome, head, refs: rest.filter((line) => line.startsWith("refs/")), log: rest.at(-1) };
  }

  const [pinned, failing] = await Promise.all([run(git.passing), run(git.failing)]);
  console.log(JSON.stringify({ pinned, failing }, null, 2));
  assert.equal(pinned.exitCode, 0, "the job at the passing revision exits 0");
  assert.equal(pinned.head, git.passing, "the job checked out its pinned revision");
  assert.equal(pinned.log, "tests passed");
  assert.equal(failing.exitCode, 4, "the job at the failing revision keeps its exit code");
  assert.equal(failing.head, git.failing);
  assert.equal(failing.log, "tests failed");
  for (const result of [pinned, failing]) assert.deepEqual(result.refs.sort(), git.refs, "the job has every ref");
  assert.equal(git.credentialsUsed(), 2, "each job fetched with its own credential");
  // Each workspace's lease ends with it, so a copied credential stops working.
  const leaked = () => live.lease.credentials().filter((credential) => live.lease.accepts(`Bearer ${credential}`));
  await waitFor(async () => leaked().length === 0, 120_000, "Git credentials revoked");
  assert.deepEqual(await live.vms(), [], "no VM remains");
  console.log(
    JSON.stringify(
      {
        revision: await live.revision(),
        image: ci.image,
        credentials: git.credentialsUsed(),
        refusedRequests: git.refused(),
      },
      null,
      2,
    ),
  );
} finally {
  git.close();
  await live.close();
}
