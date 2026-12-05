// A private Git repository for live checks. It serves Git's "dumb" HTTP protocol, which is
// plain static files, and answers only requests whose bearer credential `accepts` approves,
// such as a live workspace lease. Its history has a passing revision and a later failing one.
import { mkdir, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { command } from "./local-process";

export async function startPrivateGit(directory: string, accepts: Accepts) {
  const work = join(directory, "work");
  const bare = join(directory, "repo.git");
  await mkdir(work, { recursive: true });
  const git = async (...args: string[]) => (await command(["git", ...args], { cwd: work, quiet: true })).stdout.trim();
  await git("init", "-q", "-b", "main");
  await git("config", "user.email", "ci@example.test");
  await git("config", "user.name", "CI fixture");
  await writeFile(join(work, "test.sh"), "echo tests passed\n");
  await git("add", "test.sh");
  await git("commit", "-q", "-m", "Passing tests");
  const passing = await git("rev-parse", "HEAD");
  await git("tag", "v1");
  await git("branch", "release");
  await writeFile(join(work, "test.sh"), "echo tests failed\nexit 4\n");
  await git("commit", "-q", "-am", "Failing tests");
  const failing = await git("rev-parse", "HEAD");
  await git("clone", "-q", "--bare", work, bare);
  return {
    ...(await serveGit(bare, accepts)),
    passing,
    failing,
    refs: ["refs/heads/main", "refs/heads/release", "refs/tags/v1"],
  };
}

// Serves an existing bare repository the same way, such as one fetched from a Git bundle.
export async function serveBundle(directory: string, bundle: string, accepts: Accepts) {
  const bare = join(directory, "repo.git");
  await mkdir(directory, { recursive: true });
  await command(["git", "init", "-q", "--bare", bare], { quiet: true });
  await command(["git", "-C", bare, "fetch", "-q", bundle, "+refs/*:refs/*"], { quiet: true });
  return serveGit(bare, accepts);
}

type Accepts = (authorization: string | null) => boolean;

async function serveGit(bare: string, accepts: Accepts) {
  await command(["git", "update-server-info"], { cwd: bare, quiet: true });

  // Which credentials fetched, and how many requests were refused.
  const used = new Set<string>();
  let refused = 0;
  const server = Bun.serve({
    hostname: "0.0.0.0",
    port: 0,
    async fetch(request) {
      const authorization = request.headers.get("authorization");
      if (!accepts(authorization)) {
        refused += 1;
        return new Response(null, { status: 401 });
      }
      used.add(authorization as string);
      const path = resolve(bare, `.${decodeURIComponent(new URL(request.url).pathname).replace(/^\/repo\.git/, "")}`);
      const file = Bun.file(path);
      if (relative(bare, path).startsWith("..") || !(await file.exists())) return new Response(null, { status: 404 });
      return new Response(file);
    },
  });
  return {
    // The URL a VM uses: the test host's address, which the E2B orchestrators allow.
    url: (host: string) => `http://${host}:${server.port}/repo.git`,
    credentialsUsed: () => used.size,
    refused: () => refused,
    close: () => server.stop(true),
  };
}
