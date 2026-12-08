import { expect, test } from "bun:test";
import type { Sandbox } from "e2b";
import { egressImage, finiteProcess, rivetLaunch } from "./e2b-fixture.test";
import { ENGINE, stopJob } from "./engine";
import { launchWorkload, WORKLOAD } from "./workload";

// The VM side of a launch: every command the driver runs in the VM, in order.
function recordingVm() {
  const commands: string[][] = [];
  const run = async (args: string[]) => {
    commands.push(args);
    return "container-id";
  };
  const sandbox = { files: { write: async () => ({}) } } as unknown as Sandbox;
  const dockerRun = (name: string) =>
    commands.find((args) => args[0] === "docker" && args[1] === "run" && args.includes(name)) ?? [];
  return { commands, run, sandbox, dockerRun };
}

async function jobLaunch(engine: boolean) {
  const launch = await rivetLaunch((source) => {
    finiteProcess(source);
    source.spec.network = { mode: "unrestricted" };
    if (engine) source.spec.containerEngine = { memory: "2Gi" };
  });
  launch.mounts = [
    { name: "finite-output-0", target: "/workspace/artifacts", source: { kind: "host-path", path: "/controller/out" } },
  ];
  return launch;
}

const options = { egressImage, egressSigningKey: "signing" };

test("E2B starts a job's container engine in its VM before the job, with the job's folders and network", async () => {
  const vm = recordingVm();
  await launchWorkload(vm.sandbox, vm.run, await jobLaunch(true), options);
  const engine = vm.dockerRun(ENGINE);
  const job = vm.dockerRun(WORKLOAD);
  expect(vm.commands.indexOf(engine)).toBeLessThan(vm.commands.indexOf(job));
  // Its privilege stays inside the VM, and its memory is its own.
  expect(engine).toContain("--privileged");
  expect(engine.join(" ")).toContain("--memory 2g");
  // Bind mounts from the job name the same folders in the engine.
  expect(engine).toContain("type=bind,src=/var/lib/pocketcoder/outputs/finite-output-0,dst=/workspace/artifacts");
  // The job reaches the engine's socket, and the ports its containers publish on localhost.
  expect(job.join(" ")).toContain(`--network container:${ENGINE}`);
  expect(job.join(" ")).toContain("--env DOCKER_HOST=unix:///run/pocketcoder/engine/docker.sock");
  expect(job).toContain("type=bind,src=/var/lib/pocketcoder/engine/socket,dst=/run/pocketcoder/engine");
  expect(job).not.toContain("--privileged");
});

test("E2B starts no engine and nothing privileged for a job that did not ask for one", async () => {
  const vm = recordingVm();
  await launchWorkload(vm.sandbox, vm.run, await jobLaunch(false), options);
  expect(vm.dockerRun(ENGINE)).toEqual([]);
  expect(vm.commands.flat()).not.toContain("--privileged");
  expect(vm.dockerRun(WORKLOAD).join(" ")).not.toContain("DOCKER_HOST");
});

test("stopping a job also ends its engine before the outputs are copied", async () => {
  // Containers the job started could still write to its output folders after the job stopped.
  const vm = recordingVm();
  await stopJob(vm.run, { container: "job-container", engine: true }, 7);
  expect(vm.commands).toEqual([
    ["docker", "stop", "--time", "7", "job-container"],
    ["docker", "ps", "--all", "--quiet", "--filter", `name=^/${ENGINE}$`],
    ["docker", "rm", "--force", "container-id"],
  ]);
  const plain = recordingVm();
  await stopJob(plain.run, { container: "job-container" }, 7);
  expect(plain.commands).toEqual([["docker", "stop", "--time", "7", "job-container"]]);
});

test("an output collection retry can stop a job after its engine was already removed", async () => {
  let enginePresent = true;
  const run = async (args: string[]) => {
    if (args[1] === "ps") return enginePresent ? "engine-id" : "";
    if (args[1] === "rm") {
      if (!enginePresent) throw new Error("engine already removed");
      enginePresent = false;
    }
    return "";
  };
  const job = { container: "job-container", engine: true };
  await stopJob(run, job, 7);
  expect(enginePresent).toBe(false);
  await stopJob(run, job, 7);
});
