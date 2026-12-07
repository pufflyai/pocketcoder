// The container tools' host shell on this machine, for tests with a local Docker daemon.
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostShell } from "./container-tools";

export function localShell(): HostShell {
  return {
    async run(script, timeoutMs) {
      const child = Bun.spawn(["bash", "-c", script], { stdout: "pipe", stderr: "pipe", timeout: timeoutMs });
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { exitCode: child.signalCode ? null : code, stdout, stderr };
    },
    async put(content) {
      const path = join(tmpdir(), `pocketcoder-tools-${randomUUID()}`);
      await writeFile(path, content, { mode: 0o600 });
      return path;
    },
  };
}
