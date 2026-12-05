import { z } from "zod";
import { SecretNameSchema } from "../secrets/secret";
import { RepositorySchema, type SourceSpec, SourceSpecSchema } from "./template-alpha-schema";
import { SECRET_REFERENCE_PREFIX } from "./template-constants";

// v1 templates may not hold secret references, so a repository names the controller issuer
// secret that hands out its setup-only credential.
export const WorkloadSourceSchema = z.strictObject({
  kind: z.literal("git"),
  destinationMount: SourceSpecSchema.shape.destinationMount,
  repositories: z.record(
    SourceSpecSchema.shape.repositories.keyType,
    z.strictObject({ url: RepositorySchema.shape.url, credentialPolicy: SecretNameSchema.optional() }),
  ),
});
export type WorkloadSource = z.infer<typeof WorkloadSourceSchema>;

// The controller already checks out, leases and revokes alpha sources, so a v1 source becomes one.
export function workloadSourcePolicy(source: WorkloadSource): SourceSpec {
  return SourceSpecSchema.parse({
    kind: source.kind,
    destinationMount: source.destinationMount,
    repositories: Object.fromEntries(
      Object.entries(source.repositories).map(([alias, { url, credentialPolicy }]) => [
        alias,
        { url, ...(credentialPolicy ? { credential: `${SECRET_REFERENCE_PREFIX}${credentialPolicy}` } : {}) },
      ]),
    ),
  });
}
