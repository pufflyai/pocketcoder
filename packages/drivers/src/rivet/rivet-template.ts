import {
  ApiError,
  type RivetRecipeProvider,
  type RuntimeTemplatePolicy,
  runtimeTemplateDefinition,
  type WorkloadTemplate,
} from "@pstdio/pocketcoder-contracts";

export function requireRivetTemplate(manifest: WorkloadTemplate | undefined, spec: RuntimeTemplatePolicy) {
  if (manifest?.spec.profile !== "service" || spec.imagePullSecret)
    throw new ApiError(
      "template.provider_unsupported",
      "Rivet requires a service template with a public worker image.",
    );
  if (Object.keys(manifest.spec.services).length !== 1)
    throw new ApiError("template.provider_unsupported", "Rivet requires one session service.");
  const service = Object.values(manifest.spec.services)[0];
  if (manifest.spec.agentContent && service?.process?.command.at(-1) !== "pi")
    throw new ApiError("template.provider_unsupported", "Rivet template instructions and skills require Pi.");
  if (spec.network.mode === "restricted" && spec.network.allow.some((rule) => rule.allowPrivate))
    throw new ApiError("template.provider_unsupported", "Rivet workspaces cannot allow private network addresses.");
  return manifest;
}

export function resolveRivetRecipeProvider(manifest: WorkloadTemplate): RivetRecipeProvider {
  const { digest, policy } = runtimeTemplateDefinition(manifest);
  requireRivetTemplate(manifest, policy);
  if (policy.source || policy.persistence.mounts.length || policy.resources.ephemeralStorage)
    throw new ApiError("template.provider_unsupported", "Rivet recipes use fresh agentOS storage.");
  return { kind: "rivet", artifact: { kind: "rivet-recipe", id: manifest.metadata.name, build: digest } };
}
