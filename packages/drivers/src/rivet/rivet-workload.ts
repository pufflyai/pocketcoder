import {
  canonicalJson,
  InstalledWorkloadSchema,
  parseWorkloadTemplate,
  type WorkloadTemplateSnapshot,
} from "@pstdio/pocketcoder-contracts";
import type { ProviderRef } from "@pstdio/pocketcoder-runtime-core";
import { z } from "zod";
import { descriptorArtifacts, descriptorSchema, qualifyAdapters } from "../workloads/workload-policy";

// What the worker reports through the actor's `installed` action: the image it was deployed from,
// its descriptor, and the digest of each artifact it measured just now.
const EvidenceSchema = z.strictObject({
  image: z.string(),
  descriptor: descriptorSchema,
  digests: z.record(z.string(), z.string()),
});

// The worker is operator-deployed, like the supervisor in an image. Its evidence passes the same
// checks as a Docker or E2B image before admission trusts it.
export function installedWorkload(
  ref: ProviderRef,
  incarnationId: string,
  snapshot: WorkloadTemplateSnapshot,
  evidence: unknown,
) {
  const { image, descriptor, digests } = EvidenceSchema.parse(evidence);
  const spec = parseWorkloadTemplate(snapshot.manifest).manifest.spec;
  if (image !== spec.image) throw new Error("Rivet worker image differs from the template.");
  if (
    canonicalJson({ digest: descriptor.runtime.digest, protocol: descriptor.runtime.protocol }) !==
    canonicalJson(spec.runtime)
  )
    throw new Error("Installed workload runtime pin differs from its declaration.");
  for (const entry of descriptorArtifacts(descriptor)) {
    if (!entry.command.includes(entry.artifact))
      throw new Error("Installed command does not name its measured artifact.");
    if (digests[entry.artifact] !== entry.digest)
      throw new Error("Live installed artifact differs from its image pin.");
  }
  // Without input storage the adapters lose `immutable-inputs`, so templates that need attachments are refused.
  const adapters = qualifyAdapters(spec, descriptor, []);
  return InstalledWorkloadSchema.parse({
    workspaceId: ref.workspaceId,
    incarnationId,
    templateDigest: snapshot.digest,
    image: spec.image,
    runtime: spec.runtime,
    // Only the controller could place inputs in the actor, and it publishes none yet (PC-223 step 3).
    storage: { identity: `rivet-actor:${ref.id}`, profile: "controller-readonly/v1" },
    capabilities: [
      ...new Set([
        "ready-without-task",
        ...(descriptor.runtime.capabilities ?? []),
        ...Object.values(adapters).flatMap((adapter) => adapter.capabilities),
      ]),
    ],
    adapters,
  });
}
