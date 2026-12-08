import type { GitTemplateRecipe, WorkloadTemplate } from "@pstdio/pocketcoder-contracts";
import type { TemplateRow } from "@pstdio/pocketcoder-runtime-core";
import type { WorkspaceProvider } from "../workspaces/provider-operations";

export function recipeItem(recipe?: GitTemplateRecipe, manifest?: WorkloadTemplate | null) {
  if (!recipe || !manifest) return undefined;
  const { image, runtime, operations, resources } = manifest.spec;
  const packages = Object.values(manifest.spec.packages ?? {}).map(({ name, version, digest, commands }) => ({
    name,
    version,
    digest,
    commands,
  }));
  return {
    ...recipe,
    image,
    runtime,
    resources: { cpu: resources.cpu, memory: resources.memory },
    required_capabilities: [...new Set(Object.values(operations).flatMap((op) => op.requiredCapabilities))].sort(),
    ...(packages.length ? { packages } : {}),
  };
}

export function safeTemplateItem(row: TemplateRow, provider: WorkspaceProvider) {
  const recipe = recipeItem(row.spec.recipe, row.manifest);
  return {
    name: row.name,
    version: row.version,
    digest: row.digest,
    ...(row.manifest && row.manifest.kind !== "Template" ? { kind: row.manifest.kind } : {}),
    ...(row.description ? { description: row.description } : {}),
    ...(recipe ? { recipe } : {}),
    status: row.status,
    provider: provider.summary(row),
  };
}
