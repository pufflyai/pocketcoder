import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { INPUT_PROJECTION_TARGET } from "@pstdio/pocketcoder-contracts";
import type { InputProjectionRef, ProviderRef } from "@pstdio/pocketcoder-runtime-core";
import type { Sandbox } from "e2b";
import { assertInputMountTable } from "../docker/docker-input-boundary";
import type { DockerInputProjectionOptions } from "../docker/docker-inputs";
import { FilesystemInputProjection } from "../filesystem/input-projection";
import { inputId, overlaps } from "../filesystem/projection-paths";
import type { SandboxCommand } from "./command";

export const VM_DATA = "/var/lib/pocketcoder";
export const VM_INPUT = `${VM_DATA}/inputs`;

export function inputMount() {
  return `type=bind,src=${VM_INPUT},dst=${INPUT_PROJECTION_TARGET},readonly,bind-propagation=rprivate,bind-recursive=disabled`;
}

function inputScope(ref: ProviderRef) {
  return { workspaceId: inputId(String(ref.workspaceId)), projectionId: inputId(String(ref.inputProjectionId)) };
}

export class E2bInputs {
  private readonly staging: FilesystemInputProjection;

  constructor(options: DockerInputProjectionOptions) {
    this.staging = new FilesystemInputProjection(options);
  }

  async inspect(run: SandboxCommand, ref: ProviderRef, container: string) {
    const scope = inputScope(ref);
    const actual = JSON.parse(await run(["docker", "inspect", "--format", "{{json .}}", container]));
    const mounts: { Type: string; Source: string; Destination: string; RW: boolean; Propagation: string }[] =
      actual.Mounts;
    const input = mounts.find((mount) => mount.Destination === INPUT_PROJECTION_TARGET);
    if (
      actual.Id !== container ||
      !input ||
      input.Type !== "bind" ||
      input.Source !== VM_INPUT ||
      input.RW ||
      input.Propagation !== "rprivate" ||
      mounts.some((mount) => mount !== input && overlaps(mount.Destination, INPUT_PROJECTION_TARGET)) ||
      actual.HostConfig.Privileged ||
      !actual.HostConfig.ReadonlyRootfs ||
      actual.HostConfig.CapAdd?.length ||
      !actual.HostConfig.CapDrop?.includes("ALL")
    )
      throw new Error("E2B input mount is not read-only and isolated.");
    const pid = actual.State.Pid;
    if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("E2B workload has no live mount table.");
    // The VM and its Docker daemon share the host filesystem. Read through the
    // live process root to catch a changed backing directory or a target alias.
    const [backing, mounted] = (
      await run([
        "stat",
        "--dereference",
        "--format=%d:%i",
        "--",
        VM_INPUT,
        `/proc/${pid}/root${INPUT_PROJECTION_TARGET}`,
      ])
    ).split("\n");
    if (backing !== mounted) throw new Error("E2B input backing changed during the workspace lifetime.");
    assertInputMountTable(await run(["cat", `/proc/${pid}/mountinfo`]), INPUT_PROJECTION_TARGET, []);
    return { profile: "controller-readonly/v1" as const, identity: `e2b:${ref.id}:${scope.projectionId}` };
  }

  async publish(
    sandbox: Sandbox,
    run: SandboxCommand,
    ref: ProviderRef,
    incarnation: string,
    input: InputProjectionRef,
  ) {
    const scope = inputScope(ref);
    await this.staging.prepare(scope);
    const published = await this.staging.publish(scope, incarnation, input);
    const destination = `${VM_INPUT}/${published.manifestId}`;
    const pending = `${VM_DATA}/pending-${randomUUID()}`;
    const localDirectory = join(this.staging.path(scope), published.manifestId);
    const names = await readdir(localDirectory);
    const checks: string[] = [];
    await run(["mkdir", "-m", "0700", pending]);
    try {
      for (const name of names) {
        const file = Bun.file(join(localDirectory, name));
        const hash = new Bun.CryptoHasher("sha256");
        for await (const chunk of file.stream()) hash.update(chunk);
        const checksum = hash.digest("hex");
        const path = `${pending}/${name}`;
        await sandbox.files.write(path, file, { user: "root", requestTimeoutMs: 30_000 });
        checks.push(`${checksum}  ${name}`);
      }
      await run([
        "sh",
        "-eu",
        "-c",
        'cd "$1"; printf "%s\\n" "$3" | sha256sum --check --status; chmod 0444 -- ./*; chmod 0555 .; mv -T -n -- "$1" "$2"; cd "$2"; printf "%s\\n" "$3" | sha256sum --check --status',
        "publish",
        pending,
        destination,
        checks.join("\n"),
      ]);
    } finally {
      await run(["rm", "-rf", "--", pending]);
    }
    return published;
  }

  async release(run: SandboxCommand, ref: ProviderRef, manifestId: string) {
    await run(["rm", "-rf", "--", `${VM_INPUT}/${inputId(manifestId)}`]);
    await this.staging.release(inputScope(ref), manifestId);
  }

  async purge(workspaceId: string) {
    await this.staging.purge(workspaceId);
  }
}
