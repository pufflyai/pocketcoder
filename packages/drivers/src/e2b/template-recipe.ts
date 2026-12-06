import { createHash } from "node:crypto";
import type { RuntimeTemplatePolicy, WorkloadContainerEngine, WorkloadTemplate } from "@pstdio/pocketcoder-contracts";
import { ApiClient, ConnectionConfig, type ConnectionOpts, Template } from "e2b";
import { ENGINE_IMAGE } from "./engine";

// Change RECIPE whenever the build steps change, so every workload gets a fresh E2B build.
const RECIPE = "pocketcoder-e2b-docker/v1";
export const E2B_BASE_IMAGE = "ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391";
// Self-hosted E2B runs x86_64 KVM workers.
const DOCKER = {
  url: "https://download.docker.com/linux/static/stable/x86_64/docker-29.10.1.tgz",
  sha256: "061642059fa7f2ed9b2f04a327a951cff4249585cf04b2661c2a6539197c9962",
};
export const E2B_BUILD_TAG_FILE = "/etc/pocketcoder-build-tag";
const PINNED_IMAGE = /^[^@\s]+@sha256:[0-9a-f]{64}$/;
const DOCKER_READY = "for i in $(seq 1 60); do docker info >/dev/null 2>&1 && exit 0; sleep 1; done; exit 1";

export interface E2bVmResources {
  cpuCount: number;
  memoryMB: number;
}

const even = (value: number) => 2 * Math.ceil(value / 2);
const mebibytes = (memory: string) =>
  memory.endsWith("Gi") ? Number(memory.slice(0, -2)) * 1024 : Number(memory.slice(0, -2));

// E2B accepts 1 or an even number of vCPUs. Docker's `--cpus` still caps the workload, and the
// extra 1 GiB holds Docker and the egress companion beside its memory limit. A job's container
// engine gets its own memory on top. The VM disk is the E2B team's disk size (DISK_MB).
export function e2bVmResources(
  { cpu, memory }: Pick<RuntimeTemplatePolicy["resources"], "cpu" | "memory">,
  engine?: WorkloadContainerEngine,
) {
  const cores = cpu.endsWith("m") ? Number(cpu.slice(0, -1)) / 1000 : Number(cpu);
  const workloadMemory = mebibytes(memory);
  const engineMemory = engine ? mebibytes(engine.memory) : 0;
  const cpuCount = even(cores);
  const memoryMB = even(workloadMemory + engineMemory + 1024);
  if (cores <= 0 || workloadMemory <= 0 || !Number.isSafeInteger(cpuCount) || !Number.isSafeInteger(memoryMB))
    throw new Error("E2B CPU and memory must be positive and fit in whole VM units.");
  return { cpuCount, memoryMB } satisfies E2bVmResources;
}

export function e2bTemplateAlias(images: string[], resources: E2bVmResources, gitRecipe = false) {
  if (!images.length || images.some((image) => !PINNED_IMAGE.test(image)))
    throw new Error("E2B templates need digest-pinned images.");
  const recipe = gitRecipe ? `${RECIPE}-verified` : RECIPE;
  const identity = JSON.stringify([recipe, E2B_BASE_IMAGE, DOCKER, [...new Set(images)].sort(), resources]);
  return `pocketcoder-${createHash("sha256").update(identity).digest("hex").slice(0, 20)}`;
}

export function e2bTemplate(
  { spec, manifest }: { spec: RuntimeTemplatePolicy; manifest?: WorkloadTemplate | null },
  egressImage?: string,
  gitRecipe = false,
) {
  if (spec.network.mode === "restricted" && !egressImage)
    throw new Error("Restricted E2B workspaces need POCKETCODER_EGRESS_IMAGE.");
  const engine = manifest?.spec.containerEngine;
  const images = [spec.image];
  if (spec.network.mode === "restricted") images.push(egressImage as string);
  if (engine) images.push(ENGINE_IMAGE);
  const resources = e2bVmResources(spec.resources, engine);
  return { images, resources, alias: e2bTemplateAlias(images, resources, gitRecipe) };
}

// E2B creates the alias and its "default" tag when a build is requested, even if that
// build later fails. Only the status of the tagged build shows that the VM image exists.
// Resolves the finished build the alias points at, or null when there is none.
export async function e2bTemplateBuild(alias: string, connection: ConnectionOpts) {
  const client = new ApiClient(new ConnectionConfig(connection));
  const found = await client.api.GET("/templates/aliases/{alias}", { params: { path: { alias } } });
  if (found.response.status === 404) return null;
  if (!found.data) throw new Error(`E2B alias lookup failed with HTTP ${found.response.status}`);
  const templateId = found.data.templateID;
  const tag = (await Template.getTags(templateId, connection)).find(({ tag }) => tag === "default");
  if (!tag) return null;
  const build = await Template.getBuildStatus({ templateId, buildId: tag.buildId }, connection);
  return build.status === "ready" ? { templateId, buildId: tag.buildId } : null;
}

// The VM boots with Docker running and the workload images already loaded,
// so a launch starts containers without pulling from a registry.
export function e2bTemplateRecipe(images: string[], buildTag?: string) {
  const shellString = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const pulls = images.map((image) => `docker pull --quiet ${shellString(image)}`).join(" && ");
  const recipe = Template()
    .fromImage(E2B_BASE_IMAGE)
    .setUser("root")
    .aptInstall(["ca-certificates", "curl", "iptables"])
    .runCmd(
      [
        `curl -fsSL '${DOCKER.url}' -o /tmp/docker.tgz`,
        `echo '${DOCKER.sha256}  /tmp/docker.tgz' | sha256sum -c -`,
        "tar -xzf /tmp/docker.tgz --strip-components=1 -C /usr/local/bin",
        "rm /tmp/docker.tgz",
      ].join(" && "),
    )
    .runCmd(
      [
        "(dockerd >/tmp/dockerd-build.log 2>&1 &)",
        `(${DOCKER_READY})`,
        pulls,
        'kill "$(cat /var/run/docker.pid)"',
        "while [ -e /var/run/docker.pid ]; do sleep 1; done",
      ].join(" && "),
    );
  // Keep the unique stamp after the image pulls so E2B can reuse their cached layers.
  if (buildTag) recipe.runCmd(`printf '%s' ${shellString(buildTag)} > ${E2B_BUILD_TAG_FILE}`);
  return recipe.setStartCmd("dockerd >/var/log/dockerd.log 2>&1", "docker info >/dev/null");
}
