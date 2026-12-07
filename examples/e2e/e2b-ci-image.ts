// Builds and pushes a small CI image for finite process templates: Bun, the PocketCoder
// supervisor and an image descriptor that declares one process adapter. E2B templates are
// built from registry images, so log in to the registry before running a check that uses it.
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { sha256Hex } from "@pstdio/pocketcoder-contracts";
import { command } from "./local-process";

const ROOT = resolve(import.meta.dir, "../..");
const BASE = "oven/bun:1.4.4@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d";
const SUPERVISOR = "/opt/pocketcoder/supervisor.js";
const CAPABILITIES = [
  "ready-without-task",
  "live-inputs",
  "immutable-inputs",
  "serial-operations",
  "retained-exports",
  "explicit-start",
  "exact-exit",
  "targeted-cancel",
  "stop-before-export",
];

export async function buildCiImage(directory: string, repository: string) {
  await mkdir(directory, { recursive: true });
  const compiled = await Bun.build({
    entrypoints: [resolve(ROOT, "packages/supervisor/src/index.ts")],
    target: "bun",
    outdir: directory,
    naming: "supervisor.js",
  });
  if (!compiled.success) throw new Error("Supervisor build failed");
  const digest = `sha256:${sha256Hex(await Bun.file(join(directory, "supervisor.js")).bytes())}`;
  const runtime = { digest, protocol: "pocketcoder.workload/v1" };
  const descriptor = {
    format: "pocketcoder.image/v1",
    codeRoots: ["/opt", "/usr", "/bin", "/sbin", "/lib", "/lib64"],
    runtime: {
      ...runtime,
      artifact: SUPERVISOR,
      command: ["/usr/local/bin/bun", SUPERVISOR, "supervise", "--launch-input", "/run/pocketcoder/input"],
      entrypoint: ["/usr/local/bin/docker-entrypoint.sh"],
      // The image has Git, so its supervisor can check out a template's private source.
      capabilities: [...CAPABILITIES, "source-checkout"],
    },
    adapters: {
      main: {
        kind: "process",
        digest,
        protocol: "pocketcoder.process/v1",
        artifact: SUPERVISOR,
        capabilities: CAPABILITIES,
        command: ["/usr/local/bin/bun", SUPERVISOR],
        environment: [],
      },
    },
  };
  await writeFile(join(directory, "workload.json"), JSON.stringify(descriptor));
  // git lets a job check out the revision it was given.
  await writeFile(
    join(directory, "Dockerfile"),
    `FROM ${BASE}\nRUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*\nCOPY supervisor.js workload.json /opt/pocketcoder/\n`,
  );
  const tag = `${repository}:ci-${digest.slice(7, 19)}`;
  await command(["docker", "build", "-q", "-t", tag, directory], { quiet: true });
  await command(["docker", "push", "-q", tag], { quiet: true });
  const pushed = await command(["docker", "image", "inspect", "--format", "{{index .RepoDigests 0}}", tag], {
    quiet: true,
  });
  return { image: pushed.stdout, runtime, adapterDigest: digest };
}
