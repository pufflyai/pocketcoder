import { readdir } from "node:fs/promises";
import { resolveDockerImage, runDocker } from "./docker-command";

// Docker runs as root, but a local controller often does not. What the workload user writes into
// host-path storage, such as a source checkout, then belongs to that user, and the controller
// cannot delete it. A short root helper from the workload's own image removes it instead, as the
// daemon-host input probes do. It may only bypass file permissions and has no network.
export function dockerStorageReclaim(bin = "docker") {
  return async (root: string, image: string) => {
    const children = await readdir(root);
    await runDocker(bin, [
      "run",
      "--rm",
      "--network",
      "none",
      "--read-only",
      "--user",
      "0:0",
      "--cap-drop",
      "ALL",
      "--cap-add",
      "DAC_OVERRIDE",
      "--security-opt",
      "no-new-privileges",
      "--mount",
      `type=bind,src=${root},dst=/storage`,
      "--entrypoint",
      "rm",
      await resolveDockerImage(bin, image),
      "-rf",
      "--",
      ...children.map((child) => `/storage/${child}`),
    ]);
  };
}
