import { posix } from "node:path";
import { WORKSPACE_ROOT, type WorkspaceSandbox } from "./agentos-sandbox";

export function publicationPath(sessionId: string, roots: string[], path: string) {
  if (path.includes("\0") || path.split(/[\\/]/).includes("..")) throw new Error("Unsafe publication path");
  const cwd = `${WORKSPACE_ROOT}/${sessionId}`;
  const absolute = posix.resolve(cwd, path);
  if (!absolute.startsWith(`${cwd}/`) || !roots.some((root) => absolute.startsWith(`${root}/`)))
    throw new Error("Publication path is outside the session's output roots");
  return absolute;
}

// Run inside agentOS so the read can hold a guest descriptor and enforce the byte cap before allocating.
async function snapshot(path: string, maxBytes: number) {
  const fs = await import("node:fs");
  const matches = (a: import("node:fs").Stats, b: import("node:fs").Stats) =>
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mode === b.mode &&
    a.mtimeMs === b.mtimeMs &&
    a.nlink === b.nlink;
  function regularFile() {
    if (fs.realpathSync(path) !== path) throw new Error("Publication source must not contain links");
    const stat = fs.lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("Publication source must be a regular file without links");
    return stat;
  }
  try {
    const expected = regularFile();
    const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
    const fd = fs.openSync(path, flags);
    try {
      const file = fs.fstatSync(fd);
      if (!matches(expected, file)) throw new Error("Publication source changed before reading");
      if (file.size > maxBytes) throw new Error("Publication byte limit exceeded");
      const bytes = Buffer.alloc(file.size);
      let offset = 0;
      while (offset < bytes.length) {
        const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!count) throw new Error("Publication source changed while being read");
        offset += count;
      }
      if (!matches(file, fs.fstatSync(fd)) || !matches(file, regularFile()))
        throw new Error("Publication source changed while being read");
      return { bytes: bytes.toString("base64") };
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export async function readPublication(
  evaluate: WorkspaceSandbox["evaluate"],
  path: string,
  maxBytes: number,
  signal: AbortSignal,
) {
  const result = await evaluate<Awaited<ReturnType<typeof snapshot>>>(
    `(${snapshot.toString()})(${JSON.stringify(path)}, ${maxBytes})`,
    { signal },
  );
  if (result.outcome !== "succeeded") throw new Error(result.error.message);
  if ("error" in result.value) throw new Error(result.value.error);
  return Buffer.from(result.value.bytes, "base64");
}
