import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSource } from "./source";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function git(root: string, ...args: string[]) {
  const child = Bun.spawn(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code) throw new Error(stderr.trim());
  return stdout.trim();
}

// A clone with an `origin/main` and one local commit on top of it, as a developer has.
async function checkout() {
  const root = await mkdtemp(join(tmpdir(), "remote-testing-source-"));
  roots.push(root);
  const upstream = join(root, "upstream");
  const work = join(root, "work");
  await Bun.$`git init -q -b main ${upstream}`.quiet();
  await git(upstream, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "base");
  await Bun.$`git clone -q ${upstream} ${work}`.quiet();
  await writeFile(join(work, "a.txt"), "change\n");
  await git(work, "add", "a.txt");
  await git(work, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "change");
  return { work, base: await git(upstream, "rev-parse", "HEAD"), head: await git(work, "rev-parse", "HEAD") };
}

test("a run pins the checked-out commit and the local base ref", async () => {
  const { work, base, head } = await checkout();
  const source = await resolveSource((args) => git(work, ...args), { baseRef: "origin/main" });
  expect(source).toEqual({ revision: head, baseRef: "origin/main", baseSha: base });
});

test("a named ref pins that commit even when the working tree has edits", async () => {
  const { work, base } = await checkout();
  await writeFile(join(work, "a.txt"), "uncommitted\n");
  const source = await resolveSource((args) => git(work, ...args), { ref: "origin/main", baseRef: "origin/main" });
  expect(source.revision).toBe(base);
});

test("uncommitted edits are refused, because the remote job cannot see them", async () => {
  const { work } = await checkout();
  await writeFile(join(work, "new.txt"), "untracked\n");
  await expect(resolveSource((args) => git(work, ...args), { baseRef: "origin/main" })).rejects.toThrow(
    /uncommitted changes/,
  );
});

test("the base must be a remote-tracking ref", async () => {
  const { work } = await checkout();
  await expect(resolveSource((args) => git(work, ...args), { baseRef: "main" })).rejects.toThrow(/origin\//);
});
