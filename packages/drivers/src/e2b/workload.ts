import { finiteOutputMounts, INPUT_PROJECTION_TARGET } from "@pstdio/pocketcoder-contracts";
import type { WorkspaceLaunch } from "@pstdio/pocketcoder-runtime-core";
import type { Sandbox, SandboxNetworkOpts } from "e2b";
import { appendSecurityOptions, appendWorkspaceMounts } from "../docker/docker-args";
import { createDockerEgress } from "../docker/docker-egress";
import { type EgressDriverOptions, egressConfig, workspaceInput } from "../egress/egress";
import { overlaps } from "../filesystem/projection-paths";
import type { SandboxCommand } from "./command";
import { dockerMemory, engineWorkloadArgs, startEngine } from "./engine";
import { inputMount, VM_DATA, VM_INPUT } from "./inputs";
import { vmMounts, vmOutput } from "./outputs";

export const WORKLOAD = "pocketcoder-workspace";
const EGRESS = "pocketcoder-egress";

// The workspace supervisor runs services and finite processes (such as CI jobs) alike.
const PROFILES = new Set(["service", "finite-process"]);

export function checkLaunch(launch: WorkspaceLaunch) {
  const { workspace, mounts, secrets, input } = launch;
  const { manifest, spec } = workspace.templateSnapshot;
  if (!manifest || !PROFILES.has(manifest.spec.profile) || input.restore || spec.imagePullSecret)
    throw new Error("E2B requires a service or finite process template with a public image and fresh storage.");
  // Controller folders stand for VM folders only: finite job outputs, which the driver copies
  // back at stop, and a source checkout, which the supervisor fetches in the VM and ends with it.
  const folders = new Set(finiteOutputMounts(manifest.spec).map(({ name }) => name));
  if (workspace.sourceDescriptor && spec.source) folders.add(spec.source.destinationMount);
  const unsupported = mounts.some(
    ({ name, source }) => source.kind !== "tmpfs" && !(source.kind === "host-path" && folders.has(name)),
  );
  if (secrets.length || unsupported) throw new Error("E2B cannot use host mounts or mounted secrets.");
  const targets = [...mounts.map(({ target }) => target), ...spec.security.writableMemoryPaths];
  if (targets.some((target) => overlaps(target, INPUT_PROJECTION_TARGET)))
    throw new Error("E2B workspace mount overlaps the input projection.");
}

// The egress companion enforces the template policy. The VM rule is a second
// boundary in case the companion fails open.
export function workspaceNetwork({ workspace, input }: WorkspaceLaunch): SandboxNetworkOpts {
  const policy = workspace.templateSnapshot.spec.network;
  if (policy.mode !== "restricted") return { allowPublicTraffic: false };
  const domains = policy.allow.map(({ domain }) => domain);
  return {
    allowPublicTraffic: false,
    denyOut: ["0.0.0.0/0"],
    allowOut: [...new Set([new URL(input.server_url).hostname, ...domains])],
  };
}

export async function launchWorkload(
  sandbox: Sandbox,
  run: SandboxCommand,
  launch: WorkspaceLaunch,
  egress: EgressDriverOptions,
) {
  const { workspace, input } = launch;
  const spec = workspace.templateSnapshot.spec;
  const engine = workspace.templateSnapshot.manifest?.spec.containerEngine;
  const restricted = spec.network.mode === "restricted";
  const inputFile = `${VM_DATA}/launch.json`;
  const egressFile = `${VM_DATA}/egress.json`;
  await run(["mkdir", "-m", "0700", VM_DATA]);
  await run(["mkdir", "-m", "0755", VM_INPUT]);
  await sandbox.files.write(inputFile, JSON.stringify(restricted ? workspaceInput(input) : input), { user: "root" });
  await run(["chmod", "0644", inputFile]);
  const { uid, gid } = spec.security;
  for (const { name, source } of launch.mounts)
    if (source.kind === "host-path")
      await run(["install", "-d", "-m", "0700", "-o", String(uid), "-g", String(gid), vmOutput(name)]);

  const mounts = vmMounts(launch.mounts);
  if (engine) await startEngine(run, engine, mounts, gid);

  // The VM template already holds the digest-pinned images, so launches never pull.
  if (restricted) {
    await sandbox.files.write(
      egressFile,
      JSON.stringify(egressConfig(egress, input, spec.network, workspace.deadlineAt)),
      { user: "root" },
    );
    await run(["chmod", "0600", egressFile]);
    await createDockerEgress(
      { ...egress, network: "", dockerBin: "docker", addHostGateway: false },
      EGRESS,
      `pocketcoder.egress-workspace=${workspace.id}`,
      "pocketcoder.template-digest",
      workspace.templateDigest,
      egressFile,
      (args) => run(["docker", ...args]),
    );
  }

  const args = [
    "run",
    "--detach",
    "--pull=never",
    "--name",
    WORKLOAD,
    "--restart=no",
    "--user",
    `${uid}:${gid}`,
    "--security-opt",
    "no-new-privileges",
    "--cpus",
    spec.resources.cpu.endsWith("m") ? String(Number(spec.resources.cpu.slice(0, -1)) / 1000) : spec.resources.cpu,
    "--memory",
    dockerMemory(spec.resources.memory),
    "--mount",
    `type=bind,src=${inputFile},dst=/run/pocketcoder/input,readonly`,
    "--mount",
    inputMount(),
  ];
  if (restricted) args.push("--network", `container:${EGRESS}`);
  if (engine) args.push(...engineWorkloadArgs());
  appendWorkspaceMounts(args, { ...launch, mounts });
  appendSecurityOptions(args, spec);
  for (const [key, value] of Object.entries(spec.env)) args.push("--env", `${key}=${value}`);
  return run(["docker", ...args, spec.image, ...spec.command]);
}
