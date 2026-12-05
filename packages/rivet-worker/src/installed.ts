// What this worker has installed, read again on every request. The controller checks it against the
// template's pins with the same policy it uses for a Docker or E2B image.
import { readFile } from "node:fs/promises";
import { join } from "node:path";

type Artifact = { artifact: string };
type Descriptor = { runtime: Artifact; adapters: Record<string, Artifact>; checkpoint?: Artifact };

export async function installedWorker(env: Record<string, string | undefined> = process.env) {
  // Tests install the worker under a temporary root; an image installs it at /.
  const root = env.POCKETCODER_WORKER_ROOT ?? "/";
  const descriptor = JSON.parse(await readFile(join(root, "opt/pocketcoder/workload.json"), "utf8")) as Descriptor;
  const artifacts = [descriptor.runtime, ...Object.values(descriptor.adapters), descriptor.checkpoint];
  const digests: Record<string, string> = {};
  for (const entry of artifacts) {
    if (!entry) continue;
    const bytes = await readFile(join(root, entry.artifact));
    digests[entry.artifact] = `sha256:${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`;
  }
  // The operator deploys the worker from this digest-pinned image.
  return { image: env.POCKETCODER_WORKER_IMAGE, descriptor, digests };
}
