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
  inputTransfer: boolean,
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
  const adapters = qualifyAdapters(spec, descriptor, []);
  // Rivet's Pi adapter fetches the pinned inputs from the controller during a turn.
  for (const [name, adapter] of Object.entries(adapters)) {
    if (inputTransfer && descriptor.adapters[name]?.capabilities.includes("immutable-inputs"))
      adapter.capabilities.push("immutable-inputs");
  }
  return InstalledWorkloadSchema.parse({
    workspaceId: ref.workspaceId,
    incarnationId,
    templateDigest: snapshot.digest,
    image: spec.image,
    runtime: spec.runtime,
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
