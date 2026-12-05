import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { ExecSpecSchema } from "@pstdio/pocketcoder-contracts";
import { fixture } from "../agent/waiting-supervisor-fixture.test";
import { checkoutSource } from "./source-checkout";

const CREDENTIAL = "workspace-setup-credential";
let root: string;
let server: ReturnType<typeof Bun.serve>;
const commits = { first: "", second: "" };

async function git(cwd: string, ...args: string[]) {
  const child = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed`);
  return stdout.trim();
}

// A private repository over Git's dumb HTTP protocol that answers only the setup credential.
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "pc-source-checkout-"));
  const work = join(root, "work");
  const bare = join(root, "repo.git");
  await git(root, "init", "-q", "-b", "main", work);
  await git(work, "config", "user.email", "fixture@example.test");
  await git(work, "config", "user.name", "Fixture");
  await writeFile(join(work, "app.txt"), "first\n");
  await git(work, "add", "app.txt");
  await git(work, "commit", "-q", "-m", "first");
  commits.first = await git(work, "rev-parse", "HEAD");
  await git(work, "tag", "v1");
  await git(work, "branch", "release");
  await writeFile(join(work, "app.txt"), "second\n");
  await git(work, "commit", "-q", "-am", "second");
  commits.second = await git(work, "rev-parse", "HEAD");
  await git(root, "clone", "-q", "--bare", work, bare);
  await git(bare, "update-server-info");
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      if (request.headers.get("authorization") !== `Bearer ${CREDENTIAL}`) return new Response(null, { status: 401 });
      const path = resolve(bare, `.${new URL(request.url).pathname.replace(/^\/repo\.git/, "")}`);
      const file = Bun.file(path);
      if (relative(bare, path).startsWith("..") || !(await file.exists())) return new Response(null, { status: 404 });
      return new Response(file);
    },
  });
});

afterAll(async () => {
  server.stop(true);
  await rm(root, { recursive: true, force: true });
});

async function checkout(revision: string, credential: string | null = CREDENTIAL) {
  const destination = await mkdtemp(join(root, "workspace-"));
  const exec = ExecSpecSchema.parse({
    setup: [],
    harness: null,
    env: {},
    services: {},
    timeouts: { start: "1m", maxAge: "1h", idle: "1h", disconnectGrace: "1s", terminateGrace: "1s" },
    persistence: { mounts: [], conversation_restore: "filesystem_only" },
    checkpoint_hook: null,
    outputs: {},
    source: {
      kind: "git",
      repository: "app",
      revision,
      url: `http://127.0.0.1:${server.port}/repo.git`,
      destination,
      credential,
    },
  });
  const failed = await checkoutSource(exec, {
    send: () => true,
    log() {},
    setSetupPhase() {},
    async pump(stream) {
      await new Response(stream).text();
    },
  });
  return { failed, destination };
}

test.each([
  ["main", "second"],
  ["release", "first"],
  ["v1", "first"],
  ["first-commit", "first"],
])("checks out %s at its pinned commit", async (revision, expected) => {
  const { failed, destination } = await checkout(revision === "first-commit" ? commits.first : revision);
  expect(failed).toBeNull();
  expect(await git(destination, "rev-parse", "HEAD")).toBe(commits[expected as keyof typeof commits]);
  expect(await readFile(join(destination, "app.txt"), "utf8")).toBe(`${expected}\n`);
});

test("keeps the credential out of the checkout", async () => {
  const { destination } = await checkout("main");
  const config = await readFile(join(destination, ".git", "config"), "utf8");
  expect(config).not.toContain(CREDENTIAL);
  expect(config).toContain(`url = http://127.0.0.1:${server.port}/repo.git`);
});

test("fails for an unknown revision or a refused credential", async () => {
  expect((await checkout("missing")).failed).toBe("source-checkout");
  expect((await checkout("main", "revoked")).failed).toBe("source-checkout");
});

test("a v1 supervisor whose checkout fails exits only after the controller answers its report", async () => {
  const f = await fixture([process.execPath, "-e", "process.exit(0)"], async (exec, root) => {
    await mkdir(join(root, "src"));
    exec.source = {
      kind: "git",
      repository: "app",
      revision: "missing",
      url: `http://127.0.0.1:${server.port}/repo.git`,
      destination: join(root, "src"),
      credential: CREDENTIAL,
      credential_expires_at: new Date(Date.now() + 10_000).toISOString(),
    };
  });
  try {
    await f.waitFor(() => f.frames.some((frame) => frame.type === "process_state" && frame.payload.phase === "exited"));
    const early = await Promise.race([f.child.exited, Bun.sleep(1000).then(() => "running")]);
    expect(early).toBe("running");
    f.send("shutdown", { reason: "source_resolution_failed" });
    expect(await f.child.exited).toBe(30);
  } finally {
    await f.close();
  }
});

test("a v1 workspace checks out its source, then starts services only after the lease is revoked", async () => {
  const f = await fixture([process.execPath, "-e", "process.exit(0)"], async (exec, root) => {
    await mkdir(join(root, "src"));
    exec.source = {
      kind: "git",
      repository: "app",
      revision: "v1",
      url: `http://127.0.0.1:${server.port}/repo.git`,
      destination: join(root, "src"),
      credential: CREDENTIAL,
      credential_expires_at: new Date(Date.now() + 10_000).toISOString(),
    };
  });
  try {
    await f.waitFor(() => f.frames.some((frame) => frame.type === "setup_complete"));
    const resolved = f.frames.find((frame) => frame.type === "source_resolved");
    expect(resolved?.payload).toEqual({ repository: "app", requested_revision: "v1", resolved_commit: commits.first });
    expect(f.frames.some((frame) => frame.type === "runtime_ready")).toBe(false);
    // Work cannot start while the setup credential may still be live.
    f.send("process_start", { execution: f.execution, fingerprint: `sha256:${"a".repeat(64)}`, operation: "run" });
    const completed = f.frames.find((frame) => frame.type === "setup_complete");
    f.send("setup_complete_ack", completed?.payload);
    await f.waitFor(() => f.frames.some((frame) => frame.type === "runtime_ready"));
    expect(f.frames.some((frame) => frame.type === "finite_process")).toBe(false);
  } finally {
    f.send("shutdown", { reason: "fixture-ended" });
    await f.child.exited;
    await f.close();
  }
});
