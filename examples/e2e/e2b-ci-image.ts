// Builds a CI image for finite process templates: Git, Bun, the PocketCoder supervisor and an
// image descriptor that declares one process adapter. E2B templates are built from registry
// images, so log in to the registry before running a check that pushes one.
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { sha256Hex } from "@pstdio/pocketcoder-contracts";
import { command } from "./local-process";

const ROOT = resolve(import.meta.dir, "../..");
const BUN = "oven/bun:1.4.4@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d";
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
const GIT = "RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*";
// CI runners use a UTF-8 locale. Without one, Chromium cannot name a download "résumé.html"
// and saves it as "download".
const UTF8 = "ENV LANG=C.UTF-8";
// The Docker CLI and Compose plugin, for jobs whose template asks for a container engine.
const DOCKER_CLIENT = [
  "ADD --checksum=sha256:061642059fa7f2ed9b2f04a327a951cff4249585cf04b2661c2a6539197c9962 https://download.docker.com/linux/static/stable/x86_64/docker-29.10.1.tgz /tmp/docker.tgz",
  "ADD --checksum=sha256:cf2713394ca63900da5d00e0be12045634cea93a504e1ab2f2ae24eed7f2d359 --chmod=755 https://github.com/docker/compose/releases/download/v5.8.1/docker-compose-linux-x86_64 /usr/local/lib/docker/cli-plugins/docker-compose",
  "RUN tar -xzf /tmp/docker.tgz -C /usr/local/bin --strip-components=1 docker/docker && rm /tmp/docker.tgz",
];

// `bun` is the image Bun uses for its own jobs. `chromium` adds Playwright's Chromium and its
// system libraries for browser test suites, and the Docker client for suites that start
// containers. Playwright's own image also has Firefox and WebKit, and at 3.6 GB its pull stalls
// the E2B template build VM.
export const CI_BASES = {
  bun: { from: BUN, entrypoint: ["/usr/local/bin/docker-entrypoint.sh"], setup: [GIT, UTF8], docker: false },
  chromium: {
    from: BUN,
    entrypoint: ["/usr/local/bin/docker-entrypoint.sh"],
    setup: [
      GIT,
      UTF8,
      "ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright",
      "RUN bunx playwright@1.60.0 install --with-deps chromium && rm -rf /var/lib/apt/lists/* /root/.bun/install/cache",
      ...DOCKER_CLIENT,
    ],
    docker: true,
  },
};

// Writes the build context: the supervisor, its descriptor and a Dockerfile.
async function ciImageContext(directory: string, base: keyof typeof CI_BASES) {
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
      entrypoint: CI_BASES[base].entrypoint,
      // The image has Git, so its supervisor can check out a template's private source.
      capabilities: [...CAPABILITIES, "source-checkout", ...(CI_BASES[base].docker ? ["docker-client"] : [])],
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
  const lines = [
    `FROM ${CI_BASES[base].from}`,
    ...CI_BASES[base].setup,
    "COPY supervisor.js workload.json /opt/pocketcoder/",
  ];
  await writeFile(join(directory, "Dockerfile"), `${lines.join("\n")}\n`);
  return { runtime, adapterDigest: digest };
}

// Builds and pushes the image, and returns it pinned to its registry digest.
export async function buildCiImage(directory: string, repository: string, base: keyof typeof CI_BASES = "bun") {
  const context = await ciImageContext(directory, base);
  const tag = `${repository}:ci-${base}-${context.adapterDigest.slice(7, 19)}`;
  await command(["docker", "build", "-q", "-t", tag, directory], { quiet: true });
  await command(["docker", "push", "-q", tag], { quiet: true });
  const pushed = await command(["docker", "image", "inspect", "--format", "{{index .RepoDigests 0}}", tag], {
    quiet: true,
  });
  return { ...context, image: pushed.stdout };
}

// Builds the image for a local Docker controller, pinned to its image ID.
export async function buildLocalCiImage(directory: string, tag: string) {
  const context = await ciImageContext(directory, "bun");
  await command(["docker", "build", "-q", "-t", tag, directory], { quiet: true });
  const id = await command(["docker", "image", "inspect", "--format", "{{.Id}}", tag], { quiet: true });
  return { ...context, image: `${tag}@${id.stdout}` };
}
