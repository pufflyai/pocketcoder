import type { WorkloadContainerEngine } from "@pstdio/pocketcoder-contracts";
import type { RuntimeMountRef } from "@pstdio/pocketcoder-runtime-core";
import type { SandboxCommand } from "./command";
import { VM_DATA } from "./inputs";

// A CI job's own Docker engine: a privileged Docker-in-Docker container on the VM's Docker. Its
// privilege, containers, networks and volumes stay inside the job's VM and end with it.
export const ENGINE = "pocketcoder-engine";
// Same Docker release as the VM's own engine. The VM template holds the image, so launches never pull it.
export const ENGINE_IMAGE =
  "docker:29.10.1-dind@sha256:788c403e819858c41171119a6fa32ac79431d3ea5b50596a9712a5a7db5a1679";
const VM_ENGINE = `${VM_DATA}/engine`;
const SOCKET_DIR = "/run/pocketcoder/engine";
const ENGINE_READY = `for i in $(seq 1 60); do docker --host unix://${VM_ENGINE}/socket/docker.sock info >/dev/null 2>&1 && exit 0; sleep 1; done; exit 1`;

export function dockerMemory(memory: string) {
  return memory.replace("Mi", "m").replace("Gi", "g");
}

// Starts the engine and waits for its socket. Each of the job's folders is mounted at the same
// path as in the job, so `docker run -v "$PWD:/repo"` from the job names the job's own files.
export async function startEngine(
  run: SandboxCommand,
  engine: WorkloadContainerEngine,
  mounts: RuntimeMountRef[],
  gid: number,
) {
  await run(["install", "-d", "-m", "0700", `${VM_ENGINE}/data`]);
  await run(["install", "-d", "-m", "0750", "-g", String(gid), `${VM_ENGINE}/socket`]);
  const args = [
    "docker",
    "run",
    "--detach",
    "--pull=never",
    "--name",
    ENGINE,
    "--restart=no",
    "--privileged",
    "--memory",
    dockerMemory(engine.memory),
    // TLS is only for a TCP listener; this engine listens on its socket alone.
    "--env",
    "DOCKER_TLS_CERTDIR=",
    "--mount",
    `type=bind,src=${VM_ENGINE}/data,dst=/var/lib/docker`,
    "--mount",
    `type=bind,src=${VM_ENGINE}/socket,dst=/run/engine`,
  ];
  for (const { source, target } of mounts)
    if (source.kind === "host-path") args.push("--mount", `type=bind,src=${source.path},dst=${target}`);
  // The socket's group is the job's group, so the job's unprivileged user can use it.
  await run([...args, ENGINE_IMAGE, "dockerd", "--host=unix:///run/engine/docker.sock", `--group=${gid}`]);
  await run(["sh", "-c", ENGINE_READY], 90_000);
}

// The job shares the engine's network, so ports its containers publish are on the job's localhost.
export function engineWorkloadArgs() {
  return [
    "--network",
    `container:${ENGINE}`,
    "--mount",
    `type=bind,src=${VM_ENGINE}/socket,dst=${SOCKET_DIR}`,
    "--env",
    `DOCKER_HOST=unix://${SOCKET_DIR}/docker.sock`,
  ];
}

// Stops the job, then ends its engine: containers the job started could otherwise keep
// writing to its output folders while the controller copies them.
export async function stopJob(run: SandboxCommand, job: { container: string; engine?: boolean }, graceSeconds: number) {
  await run(["docker", "stop", "--time", String(graceSeconds), job.container], (graceSeconds + 30) * 1000);
  if (!job.engine) return;
  // Output collection may retry after the engine has already been removed.
  const engine = await run(["docker", "ps", "--all", "--quiet", "--filter", `name=^/${ENGINE}$`]);
  if (engine) await run(["docker", "rm", "--force", engine], 60_000);
}
