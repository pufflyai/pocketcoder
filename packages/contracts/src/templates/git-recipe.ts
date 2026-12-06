import { z } from "zod";
import { ProviderArtifactSchema } from "../workspaces/provider-artifact";
import {
  WorkloadCapabilitySchema,
  WorkloadDigestSchema,
  WorkloadImageSchema,
  WorkloadRuntimePinSchema,
} from "./workload-capabilities";

export const GitTemplateSourceSchema = z.strictObject({
  url: z
    .string()
    .max(2048)
    .refine((value) => {
      if (!URL.canParse(value)) return false;
      const url = new URL(value);
      const loopback = url.hostname === "127.0.0.1" || url.hostname === "[::1]";
      return (
        (url.protocol === "https:" || (url.protocol === "http:" && loopback)) &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash &&
        url.pathname !== "/" &&
        url.href === value
      );
    }, "Expected a repository URL over HTTPS without credentials, a query, or a fragment."),
  revision: z.string().regex(/^[0-9a-f]{40}$/, "Expected a full Git commit ID."),
  path: z
    .string()
    .max(256)
    .regex(/^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.json$/, "Expected a repository-relative JSON path."),
});
export type GitTemplateSource = z.infer<typeof GitTemplateSourceSchema>;

const E2bRecipeProviderSchema = z.strictObject({
  kind: z.literal("e2b"),
  build_tag: z.string().regex(/^pc-build-[0-9a-f]{20}-[0-9a-f]{24}$/),
  vm: z.strictObject({
    cpu_count: z.number().int().positive(),
    memory_mib: z.number().int().positive(),
    disk_mib: z.number().int().positive(),
  }),
  artifact: ProviderArtifactSchema.extend({ kind: z.literal("e2b-template") }),
  base_image: WorkloadImageSchema,
  egress_image: WorkloadImageSchema.optional(),
});
export type E2bRecipeProvider = z.infer<typeof E2bRecipeProviderSchema>;

const RivetRecipeProviderSchema = z.strictObject({
  kind: z.literal("rivet"),
  artifact: ProviderArtifactSchema.extend({ kind: z.literal("rivet-recipe"), build: WorkloadDigestSchema }),
});
export type RivetRecipeProvider = z.infer<typeof RivetRecipeProviderSchema>;

export const RecipeProviderSchema = z.discriminatedUnion("kind", [E2bRecipeProviderSchema, RivetRecipeProviderSchema]);
export type RecipeProvider = z.infer<typeof RecipeProviderSchema>;

export const GitTemplateRecipeSchema = z.strictObject({
  source: GitTemplateSourceSchema,
  provider: RecipeProviderSchema,
});
export type GitTemplateRecipe = z.infer<typeof GitTemplateRecipeSchema>;

export const GitTemplateRecipeItemSchema = GitTemplateRecipeSchema.extend({
  image: WorkloadImageSchema,
  runtime: WorkloadRuntimePinSchema,
  required_capabilities: z.array(WorkloadCapabilitySchema),
  resources: z.strictObject({ cpu: z.string(), memory: z.string() }),
  packages: z
    .array(
      z.strictObject({
        name: z.string(),
        version: z.string(),
        digest: WorkloadDigestSchema,
        commands: z.array(z.string()),
      }),
    )
    .optional(),
});
