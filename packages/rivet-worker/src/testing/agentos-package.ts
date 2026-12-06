// Builds a real agentOS package with the agentOS toolchain and serves it from this machine's
// loopback, as a template owner's package mirror would.
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkloadPackage } from "@pstdio/pocketcoder-contracts";
import { build } from "@rivet-dev/agentos-toolchain";

// Each command is a Node script, run by the sandbox's own Node.
export async function servePackage(name: string, version: string, commands: Record<string, string>) {
  const directory = await mkdtemp(join(tmpdir(), "pc-aospkg-"));
  await mkdir(join(directory, "bin"));
  const manifest = JSON.stringify({ name, version });
  await writeFile(join(directory, "package.json"), manifest);
  await writeFile(join(directory, "agentos-package.json"), manifest);
  for (const [command, script] of Object.entries(commands)) {
    await writeFile(join(directory, "bin", command), `#!/usr/bin/env node\n${script}\n`);
    await chmod(join(directory, "bin", command), 0o755);
  }
  const bytes = await Bun.file(build(directory).outAospkg).bytes();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(bytes) });
  const declaration: WorkloadPackage = {
    name,
    version,
    url: `http://127.0.0.1:${server.port}/${name}-${version}.aospkg`,
    digest: `sha256:${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`,
    commands: Object.keys(commands),
    env: {},
  };
  return {
    declaration,
    async close() {
      await server.stop(true);
      await rm(directory, { recursive: true, force: true });
    },
  };
}
