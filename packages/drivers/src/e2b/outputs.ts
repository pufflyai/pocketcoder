import { randomUUID } from "node:crypto";
import { mkdir, open, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { finiteOutputMounts } from "@pstdio/pocketcoder-contracts";
import type { RuntimeMountRef, WorkspaceLaunch } from "@pstdio/pocketcoder-runtime-core";
import { pendingOutput } from "../filesystem/export-files";
import type { SandboxCommand } from "./command";
import { VM_DATA } from "./inputs";

export const VM_OUTPUTS = `${VM_DATA}/outputs`;

// A finite job's output folder: written in the VM, copied to `path` in controller storage at stop.
export interface E2bOutput {
  name: string;
  path: string;
  maxBytes: number;
  maxFiles: number;
}

export interface OutputSource {
  run: SandboxCommand;
  read(path: string): Promise<Uint8Array>;
}

export function vmOutput(name: string) {
  return `${VM_OUTPUTS}/${name}`;
}

// The controller path stays in the provider reference, which lives in the controller's own
// database. A restarted controller copies to it without trusting anything the VM says.
export function e2bOutputs({ workspace, mounts }: WorkspaceLaunch): E2bOutput[] {
  const manifest = workspace.templateSnapshot.manifest;
  if (!manifest) return [];
  const paths = new Map(
    mounts.flatMap(({ name, source }) => (source.kind === "host-path" ? [[name, source.path]] : [])),
  );
  return finiteOutputMounts(manifest.spec).flatMap(({ name, maxBytes, maxFiles }) => {
    const path = paths.get(name);
    return path ? [{ name, path, maxBytes, maxFiles }] : [];
  });
}

// The workload container sees a VM folder in place of each controller folder.
export function vmMounts(mounts: RuntimeMountRef[]) {
  return mounts.map((mount): RuntimeMountRef => {
    if (mount.source.kind !== "host-path") return mount;
    return { ...mount, source: { kind: "host-path", path: vmOutput(mount.name) } };
  });
}

// Until a copy is done, the export reader reports these folders as lost. A VM that is gone
// before its outputs were copied must not look like a job that wrote nothing.
export async function markOutputsPending(outputs: E2bOutput[]) {
  for (const { path } of outputs) await writeFile(pendingOutput(path), "", { mode: 0o600 });
}

// Runs only after the job's container stopped, so no job process changes the folder meanwhile.
export async function collectOutputs(vm: OutputSource, outputs: E2bOutput[]) {
  for (const output of outputs) await collectOutput(vm, output);
}

// Each copy fills its own new folder, then replaces the output folder with it. Two copies at
// once never write into the same folder, and a copy that fails part-way, for example because
// the VM was removed meanwhile, leaves the earlier complete copy in place.
async function collectOutput(vm: OutputSource, output: E2bOutput) {
  const copy = `${output.path}.copy-${randomUUID()}`;
  await mkdir(copy, { mode: 0o700 });
  try {
    await copyOutput(vm, output, copy);
    await rm(output.path, { recursive: true, force: true });
    await rename(copy, output.path).catch((error) => {
      // Another copy of the same stopped VM has just put its complete result in place.
      if (!["ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
    });
    await rm(pendingOutput(output.path), { force: true });
  } finally {
    await rm(copy, { recursive: true, force: true });
  }
}

async function copyOutput(vm: OutputSource, { name, maxBytes, maxFiles }: E2bOutput, path: string) {
  const directory = vmOutput(name);
  // find -P lists links as links and never enters them. NUL ends each record because names may hold newlines.
  const listing = await vm.run(["find", "-P", directory, "-mindepth", "1", "-printf", "%y %n %s %P\\0"]);
  const entries = listing.split("\0").flatMap((record) => {
    const [type, links, size, ...name] = record.split(" ");
    return record ? [{ type, links: Number(links), size: Number(size), path: name.join(" ") }] : [];
  });
  const taken = new Set(entries.map((entry) => entry.path.split("/")[0]));
  const left = new Set<"unsafe" | "limit">();
  let files = 0;
  let bytes = 0;
  for (const entry of entries) {
    // A name that is not valid UTF-8 cannot be read back by name.
    if (entry.path.includes("�") || entry.path.split("/").some((part) => ["", ".", ".."].includes(part))) {
      left.add("unsafe");
      continue;
    }
    const target = join(path, entry.path);
    if (entry.type === "d") {
      await mkdir(target, { mode: 0o700 });
      continue;
    }
    if (entry.type !== "f" || entry.links !== 1) {
      left.add("unsafe");
      continue;
    }
    if (files >= maxFiles || entry.size > maxBytes - bytes) {
      left.add("limit");
      continue;
    }
    const content = await vm.read(`${directory}/${entry.path}`);
    if (content.length !== entry.size) {
      left.add("unsafe");
      continue;
    }
    // wx never follows or replaces an existing entry, so writes stay inside this folder.
    await writeFile(target, content, { flag: "wx", mode: 0o600 });
    files++;
    bytes += content.length;
  }
  // The export reader runs on this copy later. These stand-ins make it report the same
  // unsafe_file and export_limit errors as it would for the entries left in the VM.
  if (left.has("unsafe")) await symlink(".", join(path, unused(taken, "unsafe-entry")));
  if (left.has("limit")) {
    // A sparse file: larger than any limit, but it holds no data.
    const file = await open(join(path, unused(taken, "over-limit")), "wx", 0o600);
    await file.truncate(maxBytes + 1);
    await file.close();
  }
}

function unused(taken: Set<string | undefined>, base: string) {
  let name = base;
  for (let index = 1; taken.has(name); index++) name = `${base}-${index}`;
  return name;
}
