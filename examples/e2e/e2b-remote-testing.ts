// Live check: the controller side of the remote-testing extension on E2B. It publishes the
// `remote-tests` CI template, whose repository is a private Git server on this host that
// answers only live workspace leases, and serves the controller until stopped. A client with
// the installed extension reaches it through a tunnel and runs jobs. On exit it checks that
// no VM is left and that no Git credential still works. See e2b-ci-job.ts for the host and
// registry it needs.
//   bun run example:e2e:e2b-remote-testing --image <Rivet image@sha256> --registry <registry/path> \
//     --key-file <file> [--bundle <repo.bundle>] [--base bun|chromium] [--cpu 2] [--memory 3Gi] [--minutes 60] \
//     [--engine-memory 4Gi]
// --bundle serves that repository instead of the two-commit fixture. --engine-memory gives each job
// its own Docker engine in its VM (needs --base chromium, which has the Docker client). The client key, scoped to
// running jobs of this one template, is written to --key-file and never printed.
import assert from "node:assert/strict";
import { chmod, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { localInputEnvironment } from "../local/input-environment";
import { issueExampleAccess } from "./administration";
import { buildCiImage, CI_BASES } from "./e2b-ci-image";
import { e2bLiveFixture } from "./e2b-live-fixture";
import { flag, waitFor } from "./local-process";
import { serveBundle, startPrivateGit } from "./private-git";
import { remoteTestsTemplate } from "./remote-tests-template";

const SETUP_POLICY = "git-setup";
const minutes = Number(flag("--minutes") ?? 60);
const base = (flag("--base") ?? "bun") as keyof typeof CI_BASES;
const keyFile = flag("--key-file");
const engineMemory = flag("--engine-memory");
if (!keyFile || !(base in CI_BASES)) throw new Error("Pass --key-file <file> and --base bun|chromium.");

// Kept job outputs count against the controller's input storage capacity: one job's outputs
// against the workspace limit (stagedInputBytes, inputFiles), and all of a client's outputs
// kept for exportRetentionSeconds against the principal and instance limits. A job whose
// outputs do not fit loses all of them (storage_capacity_exhausted).
function jobOutputStorage(root: string) {
  const limits = {
    deadlineSeconds: 7200,
    finalizationSeconds: 30,
    inputFileBytes: 16 * 1024 ** 2,
    stagedInputBytes: 512 * 1024 ** 2,
    inputFiles: 2000,
    inFlightTransfers: 2,
    exportBytes: 512 * 1024 ** 2,
    exportFiles: 2000,
    unreferencedInputRetentionSeconds: 3600,
    exportRetentionSeconds: 86400,
  };
  const environment = localInputEnvironment(root, limits);
  const kept = { bytes: 16 * 1024 ** 3, files: 100_000 };
  const storage = { ...JSON.parse(environment.POCKETCODER_INPUT_STORAGE), principal: kept, instance: kept };
  return { ...environment, POCKETCODER_INPUT_STORAGE: JSON.stringify(storage) };
}

const live = await e2bLiveFixture();
const bundle = flag("--bundle");
const git = bundle
  ? await serveBundle(resolve(live.tempDir, "git"), bundle, live.lease.accepts)
  : await startPrivateGit(resolve(live.tempDir, "git"), live.lease.accepts);

try {
  const ci = await buildCiImage(resolve(live.tempDir, "ci-image"), `${flag("--registry")}/pocketcoder-ci`, base);
  const manifest = remoteTestsTemplate({
    ...ci,
    repositoryUrl: git.url(process.env.POCKETCODER_E2B_HOST_IP as string),
    credentialPolicy: SETUP_POLICY,
    resources: { cpu: flag("--cpu") ?? "2", memory: flag("--memory") ?? "3Gi" },
    maxAge: "2h",
    checkoutBytes: 16 * 1024 ** 3,
    exportBytes: 512 * 1024 ** 2,
    exportFiles: 2000,
    ...(engineMemory ? { containerEngine: { memory: engineMemory } } : {}),
  });
  const { directory } = await live.e2bTemplate(manifest);
  // Each job's outputs wait in controller storage until it publishes them.
  const controller = await live.startController(directory, {
    POCKETCODER_STORAGE_BACKEND: "filesystem",
    POCKETCODER_WORKSPACE_DATA_DIR: resolve(live.tempDir, "workspaces"),
    POCKETCODER_CHECKPOINT_DIR: resolve(live.tempDir, "checkpoints"),
    ...jobOutputStorage(live.tempDir),
  });
  // Only the controller holds the issuer. Each workspace's checkout lease ends before its job starts.
  await fetch(`${controller.baseUrl}/v1/secrets/${SETUP_POLICY}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${controller.ownerKey}`, "content-type": "application/json" },
    body: JSON.stringify({ type: "setup-issuer", value: live.lease.config }),
  }).then((response) => assert.ok(response.ok, "issuer stored"));
  const clientKey = await issueExampleAccess(controller.baseUrl, controller.ownerKey, {
    name: "remote-testing",
    scopes: [
      "templates:read",
      "workspaces:create",
      "workspaces:read",
      "workspaces:cancel",
      "services:relay",
      "logs:read",
      "outputs:read",
    ],
    templates: [manifest.metadata.name],
    expiresAt: new Date(Date.now() + minutes * 60_000),
  });
  await writeFile(keyFile, clientKey, { mode: 0o600 });
  await chmod(keyFile, 0o600);
  console.log(
    JSON.stringify({ controller: controller.baseUrl, template: `${manifest.metadata.name}@${manifest.spec.version}` }),
  );

  // Serve until the operator stops the check or its time is up.
  const stop = new Promise((done) => {
    process.once("SIGINT", done);
    process.once("SIGTERM", done);
  });
  await Promise.race([stop, Bun.sleep(minutes * 60_000)]);
  await waitFor(async () => (await live.vms()).length === 0, 600_000, "every job's VM removed");
  const leaked = live.lease.credentials().filter((credential) => live.lease.accepts(`Bearer ${credential}`));
  assert.deepEqual(leaked, [], "no checkout credential still works");
  console.log(
    JSON.stringify({
      revision: await live.revision(),
      image: ci.image,
      vms: (await live.vms()).length,
      checkoutLeases: live.lease.credentials().length,
      refusedGitRequests: git.refused(),
    }),
  );
} finally {
  git.close();
  await live.close();
}
