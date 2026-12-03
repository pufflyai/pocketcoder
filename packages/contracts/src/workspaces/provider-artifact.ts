import { z } from "zod";

// The immutable provider build a workspace started from, such as one E2B template build.
// A template name and version pick the recipe; this records what that recipe resolved to.
export const ProviderArtifactSchema = z.strictObject({
  kind: z.string().min(1).max(64),
  id: z.string().min(1).max(256),
  build: z.string().min(1).max(256),
});
export type ProviderArtifact = z.infer<typeof ProviderArtifactSchema>;

export function providerArtifact(ref: unknown) {
  const artifact = ref && typeof ref === "object" ? (ref as { artifact?: unknown }).artifact : undefined;
  const parsed = ProviderArtifactSchema.safeParse(artifact);
  return parsed.success ? parsed.data : null;
}
