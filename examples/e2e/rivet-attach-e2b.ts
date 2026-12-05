// Live check: a Rivet Pi session works in an E2B dev machine through an attach lease. The dev
// machine is checked out from a private Git repository at a pinned tag (see e2b-source.ts). The
// installed SDK and CLI issue the lease on the E2B controller and attach the session on the Rivet
// controller. The agent reads, edits and runs in the checkout, and the E2B side shows the same diff
// and output. Then the lease expires, is revoked, another tenant is refused, and the machine is
// replaced while attached: the old lease cannot reach the replacement, the session keeps its
// history, and a fresh lease continues the work. No real model key is used.
//   bun run example:e2e:rivet-attach-e2b --image <Rivet image@sha256> --registry <registry/path>
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseWorkloadTemplate, WorkspaceResourceSchema } from "@pstdio/pocketcoder-contracts";
import { Sandbox } from "e2b";
import { readBackPrompt } from "../harnesses/pi/fake-gateway";
import { editPrompt, runPrompt } from "../harnesses/pi/tool-prompts";
import { issueExampleAccess } from "./administration";
import { buildCiImage } from "./e2b-ci-image";
import { executionClient } from "./e2b-execution";
import { e2bLiveFixture } from "./e2b-live-fixture";
import { installClient } from "./installed-client";
import type { AttachCheck } from "./installed-client/attach-client";
import { flag, waitFor } from "./local-process";
import { startPrivateGit } from "./private-git";
import { rivetController } from "./rivet-live-fixture";

const PROGRAM = "attach-client.ts";
const SETUP_POLICY = "git-setup";
const ROOT = "/srv/app";
const RECALL = "Repeat the earlier diagnostic token.";

const live = await e2bLiveFixture();
const git = await startPrivateGit(resolve(live.tempDir, "git"), live.lease.accepts);
const evidence: Record<string, unknown> = {};
let rivet: Awaited<ReturnType<typeof rivetController>> | undefined;
let installed: Awaited<ReturnType<typeof installClient>> | undefined;

// A dev machine template: the private repository checked out into /srv/app, kept ready without a job.
async function devTemplate() {
  const ci = await buildCiImage(resolve(live.tempDir, "ci-image"), `${flag("--registry")}/pocketcoder-ci`);
  const manifest = await Bun.file(resolve(import.meta.dir, "../workloads/finite-process.json")).json();
  manifest.metadata.name = "dev-machine";
  manifest.spec.image = ci.image;
  manifest.spec.runtime = ci.runtime;
  manifest.spec.adapters.main = {
    kind: "process",
    digest: ci.adapterDigest,
    protocol: "pocketcoder.process/v1",
    command: ["sh", "-c", "true"],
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
  manifest.spec.limits.deadlineSeconds = 2400;
  manifest.spec.lifecycle = {
    persistence: { mounts: [{ name: "worktree", target: ROOT, maxBytes: 16_777_216, maxFiles: 1000 }] },
    timeouts: { start: "2m", idle: "30m", maxAge: "40m", disconnectGrace: "30s", terminateGrace: "2s" },
  };
  return { image: ci.image, ...(await live.e2bTemplate(parseWorkloadTemplate(manifest).manifest)) };
}

try {
  const template = await devTemplate();
  const e2b = await live.startController(template.directory, {
    POCKETCODER_STORAGE_BACKEND: "filesystem",
    POCKETCODER_WORKSPACE_DATA_DIR: resolve(live.tempDir, "workspaces"),
    POCKETCODER_CHECKPOINT_DIR: resolve(live.tempDir, "checkpoints"),
  });
  const owner = executionClient(e2b.baseUrl, e2b.ownerKey);
  await owner.request(`/v1/secrets/${SETUP_POLICY}`, "PUT", { type: "setup-issuer", value: live.lease.config });
  const access = (name: string) =>
    issueExampleAccess(e2b.baseUrl, e2b.ownerKey, {
      name,
      scopes: ["workspaces:read", "workspaces:create", "terminal:attach", "templates:read"],
      templates: ["*"],
      expiresAt: new Date(Date.now() + 60 * 60_000),
    });
  const devKey = await access("developer");
  const dev = executionClient(e2b.baseUrl, devKey);
  const otherTargetKeyFile = resolve(live.tempDir, "other-target.token");
  await writeFile(otherTargetKeyFile, await access("other-developer"), { mode: 0o600 });

  // A dev machine at the pinned tag. It stays ready; no job runs in it.
  async function devMachine() {
    const body = {
      external_id: randomUUID(),
      template: { name: "dev-machine" },
      source: { kind: "git", repository: "app", revision: "v1" },
    };
    const { id } = WorkspaceResourceSchema.parse(await dev.request("/v1/workspaces", "POST", body));
    const read = async () => WorkspaceResourceSchema.parse(await dev.request(`/v1/workspaces/${id}`));
    await waitFor(
      async () => !["queued", "provisioning", "connected"].includes((await read()).state),
      300_000,
      "dev machine",
    );
    assert.equal((await read()).state, "ready", "the dev machine becomes ready");
    const [vm] = await Sandbox.list({
      ...live.connection,
      query: { metadata: { "pocketcoder-workspace-id": id } },
    }).nextItems();
    if (!vm) throw new Error("E2B has no VM for the dev machine");
    return { id, vm: vm.sandboxId, read };
  }
  const first = await devMachine();
  assert.equal((await first.read()).source?.resolved_commit, git.passing);

  rivet = await rivetController(resolve(live.tempDir, "rivet"), live.lease, ["consumer", "other"], [], {
    POCKETCODER_ATTACH_TARGETS: JSON.stringify({ dev: e2b.baseUrl }),
  });
  installed = await installClient([resolve(import.meta.dir, "installed-client", PROGRAM)]);
  const client = installed;
  const base: AttachCheck = {
    agentUrl: rivet.baseUrl,
    targetUrl: e2b.baseUrl,
    keyFile: rivet.keyFiles.consumer as string,
    otherKeyFile: rivet.keyFiles.other as string,
    otherTargetKeyFile,
  };
  const run = async (step: string, check: Partial<AttachCheck> = {}) => {
    const output = await client.run(PROGRAM, [step], { ...base, ...check });
    assert.ok(output.sdk.startsWith(`file://${client.directory}/node_modules/`), output.sdk);
    return output.result;
  };
  const devEnv = { POCKETCODER_URL: e2b.baseUrl, POCKETCODER_KEY: devKey };
  const { sessionId: session } = await run("session");
  const turn = async (message: string) => {
    const done = await run("turn", { session, message });
    assert.equal(done.outcome, "completed", JSON.stringify(done));
    return done.finalResponse as string;
  };
  // Issues a lease with the installed CLI and keeps its token in a private file.
  let leases = 0;
  async function lease(workspaceId: string, ttl = 600) {
    const issued = await client.cli(
      ["workspaces", "attach-lease", "--id", workspaceId, "--session", session, "--ttl", String(ttl)],
      devEnv,
    );
    const file = resolve(live.tempDir, `lease-${++leases}.token`);
    await writeFile(file, issued.token, { mode: 0o600 });
    return { id: issued.id as string, file, token: issued.token as string, expiresAt: issued.expiresAt as string };
  }
  const attach = (workspaceId: string, leaseFile: string) => run("attach", { session, workspaceId, leaseFile });
  const leaseState = async (workspaceId: string, id: string) =>
    (await client.cli(["workspaces", "attach-lease-get", "--id", workspaceId, "--lease", id], devEnv)).state;

  // Read, edit and run in the checkout; the E2B side shows the same diff and output.
  const firstLease = await lease(first.id);
  const attached = await attach(first.id, firstLease.file);
  assert.equal(attached.status, 200, JSON.stringify(attached));
  assert.deepEqual(
    { workspaceId: attached.value.target.workspaceId, root: attached.value.target.root },
    { workspaceId: first.id, root: ROOT },
  );
  const marker = `pocketcoder-doctor-${randomUUID()}`;
  const readBack = await turn(readBackPrompt("test.sh"));
  assert.ok(readBack.startsWith("Read back: echo tests passed"), readBack);
  const edited = await turn(editPrompt("test.sh", "tests passed", `tests passed ${marker}`));
  assert.match(edited, /^Edited: /);
  const command = "sh test.sh && git -c safe.directory=/srv/app diff";
  const ran = await turn(runPrompt(command));
  const e2bSide = await live.exec(first.vm, `cd ${ROOT} && ${command}`);
  assert.ok(ran.startsWith(`Ran: tests passed ${marker}\n`), ran);
  assert.ok(e2bSide.includes(`+echo tests passed ${marker}`), e2bSide);
  assert.equal(
    ran.slice("Ran: ".length).trim(),
    e2bSide.trim(),
    "the agent and the E2B side see the same diff and output",
  );
  evidence.tools = { readBack, edited, ran: ran.split("\n").slice(0, 2), e2bSide: e2bSide.split("\n").length };
  // The dev machine never sees the lease; only the Rivet controller holds it.
  assert.ok(!(await live.guestFiles(first.vm)).includes(firstLease.token), "the dev machine holds no lease");

  // Another tenant is refused on both controllers.
  const denied = await run("denied", { session, workspaceId: first.id, leaseFile: firstLease.file });
  assert.deepEqual(
    Object.fromEntries(Object.entries(denied).map(([call, result]) => [call, (result as { status: number }).status])),
    { targetGet: 404, targetAttach: 404, targetDetach: 404, leaseCreate: 404, leaseOnOwnSession: 401 },
    JSON.stringify(denied),
  );
  evidence.otherTenant = denied;

  // Revocation ends the lease at once, and the agent sees why its tool failed.
  const revoked = await client.cli(
    ["workspaces", "attach-lease-revoke", "--id", first.id, "--lease", firstLease.id],
    devEnv,
  );
  assert.equal(revoked.state, "revoked");
  const afterRevoke = await turn(readBackPrompt("test.sh"));
  assert.ok(afterRevoke.includes("target.lease_ended"), afterRevoke);

  // A short lease expires on its own.
  const short = await lease(first.id, 30);
  assert.equal((await attach(first.id, short.file)).status, 200);
  assert.match(await turn(readBackPrompt("test.sh")), /tests passed pocketcoder-doctor-/);
  await Bun.sleep(Math.max(0, Date.parse(short.expiresAt) - Date.now()) + 1000);
  const afterExpiry = await turn(readBackPrompt("test.sh"));
  assert.ok(afterExpiry.includes("target.lease_ended"), afterExpiry);
  assert.equal(await leaseState(first.id, short.id), "expired");
  evidence.leaseEnds = { revoked: afterRevoke, expired: afterExpiry };

  // The machine is replaced while attached. Its lease ends with the machine and cannot reach the
  // replacement; the session keeps its history, and a fresh lease continues the work.
  const live1 = await lease(first.id);
  assert.equal((await attach(first.id, live1.file)).status, 200);
  await live.kill(first.vm);
  await waitFor(async () => (await first.read()).state !== "ready", 300_000, "lost dev machine");
  const afterLoss = await turn(readBackPrompt("test.sh"));
  assert.ok(afterLoss.includes("target.gone"), afterLoss);
  const replacement = await devMachine();
  const stale = await attach(replacement.id, live1.file);
  assert.equal(stale.code, "target.gone", JSON.stringify(stale));
  assert.equal(await turn(RECALL), marker, "the session keeps its history across the replacement");
  const fresh = await lease(replacement.id);
  assert.equal((await attach(replacement.id, fresh.file)).status, 200);
  const continued = await turn(runPrompt("sh test.sh"));
  assert.equal(continued, "Ran: tests passed\n", "the replacement starts from the pinned checkout");
  assert.equal((await run("target", { session })).target.workspaceId, replacement.id);
  assert.equal((await run("detach", { session })).target, null);
  assert.equal(await leaseState(replacement.id, fresh.id), "revoked", "detaching revokes the lease");
  evidence.replacement = {
    old: first.id,
    new: replacement.id,
    afterLoss,
    staleLease: stale.code,
    history: marker,
    continued,
  };
  console.log(
    JSON.stringify(
      { revision: await live.revision(), image: template.image, session, workspace: first.id, ...evidence },
      null,
      2,
    ),
  );
} catch (error) {
  for (const line of rivet?.logs() ?? []) console.error(line);
  throw error;
} finally {
  git.close();
  await rivet?.close();
  await installed?.close();
  await live.close();
}
