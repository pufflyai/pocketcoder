import { afterAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FilesystemStorageDriver } from "../filesystem/filesystem-storage";
import { runDocker } from "./docker-command";
import { dockerStorageReclaim } from "./docker-storage";

// Pulled by the integration CI job.
const image = "oven/bun@sha256:9114c058aeae42162ee16dd5084b95fe9473970bb6bcb5b232ab1630f0546895";
const available = Bun.spawnSync(["docker", "image", "inspect", image], { stdout: "ignore", stderr: "ignore" });
const roots: string[] = [];

afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

// Docker runs as root, but a local controller often does not. The workload user then owns what
// it writes, such as a source checkout, and the controller alone could not delete it.
test.skipIf(available.exitCode !== 0)("deletes storage that the workload user wrote", async () => {
  const root = await mkdtemp(join(tmpdir(), "pc-docker-storage-"));
  roots.push(root);
  const driver = new FilesystemStorageDriver({
    workspaceRoot: join(root, "workspaces"),
    checkpointRoot: join(root, "checkpoints"),
    reclaim: dockerStorageReclaim(),
  });
  const allocated = await driver.allocate({
    storageId: randomUUID(),
    workspaceId: randomUUID(),
    mounts: [{ name: "worktree", target: "/workspace", maxBytes: 1_048_576, maxFiles: 100 }],
    uid: 10001,
    gid: 10001,
    image,
  });
  const mount = allocated.mounts[0]?.source;
  if (mount?.kind !== "host-path") throw new Error("Filesystem storage gives host paths.");
  await runDocker("docker", [
    "run",
    "--rm",
    "--user",
    "10001:10001",
    "--mount",
    `type=bind,src=${mount.path},dst=/workspace`,
    "--entrypoint",
    "/bin/sh",
    image,
    "-euc",
    "mkdir -p /workspace/.git/objects && echo x > /workspace/.git/objects/a && chmod 0500 /workspace/.git",
  ]);
  await driver.deleteStorage(allocated.ref);
  expect(existsSync(join(root, "workspaces", allocated.ref.id))).toBe(false);
  expect((await driver.listStorage()).length).toBe(0);
});
