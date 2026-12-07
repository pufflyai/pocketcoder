// Builds the stand-in CLI into a pinned agentOS package, the way a consumer builds its real CLI:
// bundle the JavaScript entry point for Node as CommonJS, give it a shebang, and assemble the
// `.aospkg` with the agentOS toolchain. The digest goes into the template next to the version.
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "@rivet-dev/agentos-toolchain";

export const STAND_IN_PACKAGE = "stand-in-cli";

export async function buildStandInPackage(version: string) {
  const directory = await mkdtemp(join(tmpdir(), "pc-stand-in-"));
  try {
    const bundled = await Bun.build({
      entrypoints: [resolve(import.meta.dir, "stand-in-cli.ts")],
      target: "node",
      format: "cjs",
      define: { STAND_IN_VERSION: JSON.stringify(version) },
    });
    if (!bundled.success) throw new Error(bundled.logs.join("\n"));
    const [output] = bundled.outputs;
    if (!output) throw new Error("The stand-in CLI bundle is empty.");
    await mkdir(join(directory, "bin"));
    await writeFile(join(directory, "bin", "stand-in"), `#!/usr/bin/env node\n${await output.text()}`);
    await chmod(join(directory, "bin", "stand-in"), 0o755);
    const manifest = JSON.stringify({ name: STAND_IN_PACKAGE, version });
    await writeFile(join(directory, "package.json"), manifest);
    await writeFile(join(directory, "agentos-package.json"), manifest);
    const bytes = await Bun.file(build(directory).outAospkg).bytes();
    return {
      version,
      bytes,
      digest: `sha256:${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`,
      // The same program, for running outside the sandbox with a token the check chooses.
      script: await output.text(),
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
