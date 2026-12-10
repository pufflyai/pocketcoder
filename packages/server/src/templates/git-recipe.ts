import {
  ApiError,
  canonicalJson,
  type E2bRecipeProvider,
  type GitTemplateSource,
  WorkloadTemplateSchema,
} from "@pstdio/pocketcoder-contracts";
import { resolveRivetRecipeProvider } from "@pstdio/pocketcoder-drivers";
import type { PrincipalRow, TemplateStore } from "@pstdio/pocketcoder-runtime-core";
import { z } from "zod";
import { templateProviderKind } from "../lifecycle/hosted-workspace-driver";
import { templateAuthorized } from "../workspaces/service";
import { readGitRecipe } from "./git-recipe-source";

const RecipeFileSchema = z.strictObject({
  provider: z.enum(["e2b", "rivet"]).optional(),
  manifest: WorkloadTemplateSchema,
});

export interface GitRecipeOptions {
  repositories: string[];
  resolveE2b?: (manifest: z.infer<typeof WorkloadTemplateSchema>) => Promise<E2bRecipeProvider>;
  allowRivet?: boolean;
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
  const { manifest, provider: legacyProvider } = parsed.data;
  const kind = manifest.kind === "Template" ? legacyProvider : templateProviderKind({ manifest });
  if (!kind || (legacyProvider && legacyProvider !== kind))
    throw new ApiError("validation.invalid", "Recipe provider must match the template kind.");
  if (Number.parseFloat(manifest.spec.resources.cpu) <= 0 || Number.parseInt(manifest.spec.resources.memory, 10) <= 0)
    throw new ApiError("validation.invalid", "Recipe CPU and memory must be positive.");
  if (!templateAuthorized(principal, manifest.metadata.name))
    throw new ApiError("template.not_authorized", "This key cannot administer this template name.");
  const resolveProvider = {
    e2b: options.resolveE2b,
    rivet: options.allowRivet ? resolveRivetRecipeProvider : undefined,
  }[kind];
  if (!resolveProvider)
    throw new ApiError(
      "template.provider_unsupported",
      `This controller does not provide the recipe's ${kind} runtime.`,
    );
  const version = await store.getTemplate(manifest.metadata.name, manifest.spec.version);
  const existing = version?.spec.recipe;
  if (version && (!existing || canonicalJson(existing.source) !== canonicalJson(source)))
    throw new ApiError("template.version_immutable", "This template version already has different content.");
  const provider = existing?.provider ?? (await resolveProvider(manifest));
  return { manifest, recipe: { source, provider } };
}
