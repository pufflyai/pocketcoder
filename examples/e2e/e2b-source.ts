// Live check: an E2B workspace starts from a private Git repository at a pinned revision. The
// template names a setup issuer; the controller leases a Git credential for this workspace only,
// the supervisor checks out the revision with it, and the issuer revokes it before the workspace
// becomes ready. A job then shows the checkout and that no copy of the credential is left. A
// revision that does not exist fails its workspace before anything runs. See e2b-ci-job.ts for
// the host and registry it needs.
//   bun run example:e2e:e2b-source --image <Rivet image@sha256> --registry <registry/path>
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { executionSettled, parseWorkloadTemplate, WorkspaceResourceSchema } from "@pstdio/pocketcoder-contracts";
import { buildCiImage } from "./e2b-ci-image";
import { executionClient } from "./e2b-execution";
import { e2bLiveFixture } from "./e2b-live-fixture";
import { flag, waitFor } from "./local-process";
import { startPrivateGit } from "./private-git";

const SETUP_POLICY = "git-setup";
const ENDED = new Set(["succeeded", "failed", "canceled", "expired"]);
// Reports the checkout and counts any Git credential left in its config or the job's environment.
const job = [
  "set -eu",
  "cd /srv/app",
  "git -c safe.directory=/srv/app rev-parse HEAD > /outputs/report.txt",
  "{ git -c safe.directory=/srv/app config --list; env; } | grep -ci authorization >> /outputs/report.txt || true",
  "sh test.sh >> /outputs/report.txt 2>&1",
].join("\n");

const live = await e2bLiveFixture();
const git = await startPrivateGit(resolve(live.tempDir, "git"), live.lease.accepts);

try {
  const ci = await buildCiImage(resolve(live.tempDir, "ci-image"), `${flag("--registry")}/pocketcoder-ci`);
  const manifest = await Bun.file(resolve(import.meta.dir, "../workloads/finite-process.json")).json();
  manifest.metadata.name = "source-workspace";
  manifest.spec.image = ci.image;
  manifest.spec.runtime = ci.runtime;
  manifest.spec.adapters.main = {
    kind: "process",
    digest: ci.adapterDigest,
    protocol: "pocketcoder.process/v1",
    command: ["sh", "-c", job],
    env: { HOME: "/tmp" },
  };
  manifest.spec.source = {
    kind: "git",
    destinationMount: "worktree",
    repositories: {
      app: { url: git.url(process.env.POCKETCODER_E2B_HOST_IP as string), credentialPolicy: SETUP_POLICY },
    },
  };
  manifest.spec.network = { mode: "unrestricted" };
  manifest.spec.resources = { cpu: "1", memory: "512Mi" };
  manifest.spec.lifecycle = {
    persistence: { mounts: [{ name: "worktree", target: "/srv/app", maxBytes: 16_777_216, maxFiles: 1000 }] },
    timeouts: { start: "2m", idle: "10m", maxAge: "10m", disconnectGrace: "30s", terminateGrace: "2s" },
  };
  const { directory } = await live.e2bTemplate(parseWorkloadTemplate(manifest).manifest);
  const controller = await live.startController(directory, {
    POCKETCODER_STORAGE_BACKEND: "filesystem",
    POCKETCODER_WORKSPACE_DATA_DIR: resolve(live.tempDir, "workspaces"),
    POCKETCODER_CHECKPOINT_DIR: resolve(live.tempDir, "checkpoints"),
  });
  const client = executionClient(controller.baseUrl, controller.ownerKey);
  // Only the controller holds the issuer. Each workspace gets a setup lease that ends before it is ready.
  await client.request(`/v1/secrets/${SETUP_POLICY}`, "PUT", { type: "setup-issuer", value: live.lease.config });

  async function create(revision: string) {
    const workspace = WorkspaceResourceSchema.parse(
      await client.request("/v1/workspaces", "POST", {
        external_id: randomUUID(),
        template: { name: "source-workspace" },
        source: { kind: "git", repository: "app", revision },
      }),
    );
    return async () => WorkspaceResourceSchema.parse(await client.request(`/v1/workspaces/${workspace.id}`));
  }
  const liveSetupCredentials = () =>
    live.lease.credentials().filter((credential) => live.lease.accepts(`Bearer ${credential}`));

  // A pinned tag: the workspace is ready only after its setup credential stopped working.
  const read = await create("v1");
  await waitFor(async () => ["ready", ...ENDED].includes((await read()).state), 300_000, "source workspace ready");
  const ready = await read();
  assert.equal(ready.state, "ready", "the source workspace becomes ready");
  assert.equal(ready.source?.resolved_commit, git.passing, "the workspace reports the commit it checked out");
  assert.equal(git.credentialsUsed(), 1, "the checkout used the workspace's setup credential");
  assert.deepEqual(liveSetupCredentials(), [], "the setup credential was revoked before the workspace became ready");
  assert.ok(
    live.lease.leases().every(({ generation }) => generation === 1),
    "only setup leases were issued",
  );
  const { record } = await client.start(ready.id, {});
  await waitFor(async () => executionSettled(await record()), 300_000, "job settled");
  await waitFor(async () => ENDED.has((await read()).state), 300_000, "source workspace ended");
  const outcome = await client.result(ready.id, record, "outputs/report.txt");
  const [head, leftovers, log] = (outcome.artifact ?? "").trim().split("\n");
  assert.equal(outcome.exitCode, 0);
  assert.equal(head, git.passing, "the job sees the pinned revision");
  assert.equal(leftovers, "0", "no Git credential is left in the checkout or the job's environment");
  assert.equal(log, "tests passed");

  // A revision that does not exist fails the workspace before any job can run.
  const missing = await create("no-such-revision");
  await waitFor(async () => ENDED.has((await missing()).state), 300_000, "missing revision ended");
  const failed = await missing();
  assert.equal(failed.state, "failed", "a missing revision fails its workspace");
  assert.equal(failed.reason_code, "source_resolution_failed", "the workspace says why it failed");
  assert.equal(failed.source?.resolved_commit, null);
  await waitFor(async () => liveSetupCredentials().length === 0, 120_000, "setup credentials revoked");
  assert.deepEqual(await live.vms(), [], "no VM remains");
  console.log(
    JSON.stringify(
      {
        revision: await live.revision(),
        image: ci.image,
        ready: { state: ready.state, source: ready.source },
        job: { exitCode: outcome.exitCode, head, leftovers, log },
        missing: { state: failed.state, reason: failed.reason_code, source: failed.source },
        setupLeases: live.lease.leases().length,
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
