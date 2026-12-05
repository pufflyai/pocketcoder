import {
  ApiError,
  canonicalJson,
  type GitTemplateSource,
  type RecipeProvider,
  WorkloadTemplateSchema,
} from "@pstdio/pocketcoder-contracts";
import type { PrincipalRow, TemplateStore } from "@pstdio/pocketcoder-runtime-core";
import { z } from "zod";
import { templateAuthorized } from "../workspaces/service";
import { readGitRecipe } from "./git-recipe-source";

const RecipeFileSchema = z.strictObject({
  provider: z.literal("e2b"),
  manifest: WorkloadTemplateSchema,
});

export interface GitRecipeOptions {
  repositories: string[];
  resolveE2b?: (manifest: z.infer<typeof WorkloadTemplateSchema>) => Promise<RecipeProvider>;
}

export async function resolveGitRecipe(
  store: TemplateStore,
  principal: PrincipalRow,
  source: GitTemplateSource,
  options?: GitRecipeOptions,
) {
  if (!options?.repositories.includes(source.url))
    throw new ApiError("validation.invalid", "The Git recipe repository is not configured on this controller.");
  const parsed = RecipeFileSchema.safeParse(await readGitRecipe(source));
  if (!parsed.success) throw new ApiError("validation.invalid", "Invalid Git recipe manifest.");
  const { manifest } = parsed.data;
  if (Number.parseFloat(manifest.spec.resources.cpu) <= 0 || Number.parseInt(manifest.spec.resources.memory, 10) <= 0)
    throw new ApiError("validation.invalid", "Recipe CPU and memory must be positive.");
  if (!templateAuthorized(principal, manifest.metadata.name))
    throw new ApiError("template.not_authorized", "This key cannot administer this template name.");
  if (!options.resolveE2b)
    throw new ApiError("template.provider_unsupported", "This controller does not provide the recipe's E2B runtime.");
  const version = await store.getTemplate(manifest.metadata.name, manifest.spec.version);
  const existing = version?.spec.recipe;
  if (version && (!existing || canonicalJson(existing.source) !== canonicalJson(source)))
    throw new ApiError("template.version_immutable", "This template version already has different content.");
  const provider = existing?.provider ?? (await options.resolveE2b(manifest));
  return { manifest, recipe: { source, provider } };
}
