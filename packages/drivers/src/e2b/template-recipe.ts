import { createHash } from "node:crypto";
import type { RuntimeTemplatePolicy, WorkloadContainerEngine, WorkloadTemplate } from "@pstdio/pocketcoder-contracts";
import { ApiClient, ConnectionConfig, type ConnectionOpts, Template } from "e2b";
import { ENGINE_IMAGE } from "./engine";

// Change RECIPE whenever the build steps change, so every workload gets a fresh E2B build.
const RECIPE = "pocketcoder-e2b-docker/v1";
const BASE_IMAGE = "ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391";
// Self-hosted E2B runs x86_64 KVM workers.
const DOCKER = {
  url: "https://download.docker.com/linux/static/stable/x86_64/docker-29.10.1.tgz",
  sha256: "061642059fa7f2ed9b2f04a327a951cff4249585cf04b2661c2a6539197c9962",
};
const PINNED_IMAGE = /^[^@\s]+@sha256:[0-9a-f]{64}$/;
const DOCKER_READY = "for i in $(seq 1 60); do docker info >/dev/null 2>&1 && exit 0; sleep 1; done; exit 1";

export interface E2bVmResources {
  cpuCount: number;
  memoryMB: number;
  minFreeDiskMb: number;
}

const even = (value: number) => 2 * Math.ceil(value / 2);
const mebibytes = (memory: string) =>
  memory.endsWith("Gi") ? Number(memory.slice(0, -2)) * 1024 : Number(memory.slice(0, -2));

// E2B accepts 1 or an even number of vCPUs. Docker's `--cpus` still caps the workload,
// and the extra 1 GiB holds Docker and the egress companion beside its memory limit.
// E2B fixes the VM disk when it builds the VM image, so the build keeps free disk for every
// folder the template may fill and for its container engine.
export function e2bVmResources(
  {
    resources,
    persistence,
  }: {
    resources: Pick<RuntimeTemplatePolicy["resources"], "cpu" | "memory">;
    persistence: { mounts: { maxBytes: number }[] };
  },
  engine?: WorkloadContainerEngine,
) {
  const { cpu, memory } = resources;
  const cores = cpu.endsWith("m") ? Number(cpu.slice(0, -1)) / 1000 : Number(cpu);
  const diskBytes = persistence.mounts.reduce((sum, mount) => sum + mount.maxBytes, engine?.diskBytes ?? 0);
  return {
    cpuCount: even(cores),
    memoryMB: even(mebibytes(memory) + (engine ? mebibytes(engine.memory) : 0) + 1024),
    minFreeDiskMb: Math.ceil(diskBytes / 1024 ** 2),
  } satisfies E2bVmResources;
}

export function e2bTemplateAlias(images: string[], resources: E2bVmResources) {
  if (!images.length || images.some((image) => !PINNED_IMAGE.test(image)))
    throw new Error("E2B templates need digest-pinned images.");
  const identity = JSON.stringify([RECIPE, BASE_IMAGE, DOCKER, [...new Set(images)].sort(), resources]);
  return `pocketcoder-${createHash("sha256").update(identity).digest("hex").slice(0, 20)}`;
}

export function e2bTemplate(
  { spec, manifest }: { spec: RuntimeTemplatePolicy; manifest?: WorkloadTemplate | null },
  egressImage?: string,
) {
  if (spec.network.mode === "restricted" && !egressImage)
    throw new Error("Restricted E2B workspaces need POCKETCODER_EGRESS_IMAGE.");
  const engine = manifest?.spec.containerEngine;
  const images = [spec.image];
  if (spec.network.mode === "restricted") images.push(egressImage as string);
  if (engine) images.push(ENGINE_IMAGE);
  const resources = e2bVmResources(spec, engine);
  return { images, resources, alias: e2bTemplateAlias(images, resources) };
}

// E2B creates the alias and its "default" tag when a build is requested, even if that
// build later fails. Only the status of the tagged build shows that the VM image exists.
export async function e2bTemplateReady(alias: string, connection: ConnectionOpts) {
  const client = new ApiClient(new ConnectionConfig(connection));
  const found = await client.api.GET("/templates/aliases/{alias}", { params: { path: { alias } } });
  if (found.response.status === 404) return false;
  if (!found.data) throw new Error(`E2B alias lookup failed with HTTP ${found.response.status}`);
  const templateId = found.data.templateID;
  const tag = (await Template.getTags(templateId, connection)).find(({ tag }) => tag === "default");
  if (!tag) return false;
  const build = await Template.getBuildStatus({ templateId, buildId: tag.buildId }, connection);
  return build.status === "ready";
}

// The VM boots with Docker running and the workload images already loaded,
// so a launch starts containers without pulling from a registry.
export function e2bTemplateRecipe(images: string[]) {
  const pulls = images.map((image) => `docker pull --quiet '${image}'`).join(" && ");
  return Template()
    .fromImage(BASE_IMAGE)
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
    )
    .setStartCmd("dockerd >/var/log/dockerd.log 2>&1", "docker info >/dev/null");
}
