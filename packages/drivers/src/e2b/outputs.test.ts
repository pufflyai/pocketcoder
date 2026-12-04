import { expect, test } from "bun:test";
import { link, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readExportFiles } from "../filesystem/export-files";
import { collectOutputs, VM_OUTPUTS } from "./outputs";

// A local folder plays the stopped VM: the same find command runs on it, and reads come from it.
function localVm(root: string) {
  const local = (path: string) => path.replace(VM_OUTPUTS, root);
  return {
    run: async (args: string[]) => (await Bun.$`${args.map(local)}`.quiet().text()).trim(),
    read: async (path: string) => Bun.file(local(path)).bytes(),
  };
}

async function fixture(limits = { maxBytes: 64, maxFiles: 8 }) {
  const root = await mkdtemp(join(tmpdir(), "pocketcoder-e2b-outputs-"));
  const job = join(root, "vm", "finite-output-0");
  const storage = join(root, "storage");
  await mkdir(job, { recursive: true });
  await mkdir(join(storage, "finite-output-0"), { recursive: true });
  const output = { name: "finite-output-0", path: join(storage, "finite-output-0"), ...limits };
  return {
    root,
    job,
    storage,
    collect: () => collectOutputs(localVm(join(root, "vm")), [output]),
    // What the finite export reader later publishes from controller storage.
    exported: async () => {
      const read = await readExportFiles(
        storage,
        ["finite-output-0"],
        { bytes: limits.maxBytes, files: limits.maxFiles },
        AbortSignal.timeout(5_000),
      );
      return {
        files: Object.fromEntries(read.files.map(({ name, bytes }) => [name, Buffer.from(bytes).toString()])),
        errors: read.errors,
      };
    },
  };
}

test("E2B copies a stopped job's output files into controller storage for the export reader", async () => {
  const vm = await fixture();
  try {
    await writeFile(join(vm.job, "report.txt"), "git version 2\n");
    await mkdir(join(vm.job, "results", "unit"), { recursive: true });
    await writeFile(join(vm.job, "results", "unit", "junit file.xml"), "<testsuite/>");
    await vm.collect();
    expect(await vm.exported()).toEqual({
      files: {
        "finite-output-0/report.txt": "git version 2\n",
        "finite-output-0/results/unit/junit file.xml": "<testsuite/>",
      },
      errors: [],
    });
  } finally {
    await rm(vm.root, { recursive: true, force: true });
  }
});

test("E2B never follows a job's links out of its output folder and reports them as unsafe", async () => {
  const vm = await fixture();
  try {
    await writeFile(join(vm.root, "vm-secret"), "private");
    await writeFile(join(vm.job, "result.txt"), "ok");
    await symlink(join(vm.root, "vm-secret"), join(vm.job, "leak"));
    await symlink(vm.root, join(vm.job, "leak-folder"));
    await link(join(vm.job, "result.txt"), join(vm.job, "alias"));
    await Bun.$`mkfifo ${join(vm.job, "pipe")}`;
    await vm.collect();
    expect(await vm.exported()).toEqual({ files: {}, errors: ["unsafe_file"] });
    await rm(join(vm.job, "alias"));
    await vm.collect();
    const exported = await vm.exported();
    expect(exported).toEqual({ files: { "finite-output-0/result.txt": "ok" }, errors: ["unsafe_file"] });
    expect(JSON.stringify(exported)).not.toContain("private");
  } finally {
    await rm(vm.root, { recursive: true, force: true });
  }
});

test("E2B keeps a job's outputs within the template export limits", async () => {
  const vm = await fixture({ maxBytes: 8, maxFiles: 2 });
  try {
    await writeFile(join(vm.job, "a.txt"), "1234");
    await writeFile(join(vm.job, "b.txt"), "5678");
    await writeFile(join(vm.job, "c.txt"), "9");
    await writeFile(join(vm.job, "large.bin"), "x".repeat(1024 * 1024));
    await vm.collect();
    const exported = await vm.exported();
    expect(exported.errors).toEqual(["export_limit"]);
    expect(Object.keys(exported.files)).toHaveLength(2);
    expect(Object.values(exported.files).join("")).not.toContain("x");
  } finally {
    await rm(vm.root, { recursive: true, force: true });
  }
});

test("A retried stop replaces an earlier partial copy", async () => {
  const vm = await fixture();
  try {
    await writeFile(join(vm.storage, "finite-output-0", "stale.txt"), "from an earlier attempt");
    await writeFile(join(vm.job, "report.txt"), "fresh");
    await vm.collect();
    await vm.collect();
    expect(await readdir(join(vm.storage, "finite-output-0"))).toEqual(["report.txt"]);
    expect(await vm.exported()).toEqual({ files: { "finite-output-0/report.txt": "fresh" }, errors: [] });
  } finally {
    await rm(vm.root, { recursive: true, force: true });
  }
});
