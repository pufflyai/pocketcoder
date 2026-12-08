import {
  ApiError,
  type E2bRecipeProvider,
  runtimeTemplateDefinition,
  type WorkloadTemplate,
} from "@pstdio/pocketcoder-contracts";
import { ApiClient, ConnectionConfig, type ConnectionOpts, type Sandbox, Template } from "e2b";
import { E2B_BASE_IMAGE, E2B_BUILD_TAG_FILE, e2bTemplate, e2bTemplateBuild } from "./template-recipe";

export function e2bBuildTagPrefix(alias: string) {
  return `pc-build-${alias.slice(-20)}-`;
}

export async function selectE2bBuild(provider: E2bRecipeProvider, connection: ConnectionOpts) {
  const { id, build } = provider.artifact;
  const tags = await Template.getTags(id, connection);
  if (!tags.some(({ tag, buildId }) => tag === provider.build_tag && buildId === build))
    throw new Error("The recorded E2B build tag is unavailable.");
  return `${id}:${provider.build_tag}`;
}

async function resolveBuildDetails(
  alias: string,
  build: { templateId: string; buildId: string },
  resources: { cpuCount: number; memoryMB: number },
  connection: ConnectionOpts,
) {
  const { templateId, buildId } = build;
  const client = new ApiClient(new ConnectionConfig(connection));
  const [tags, details] = await Promise.all([
    Template.getTags(templateId, connection),
    client.api.GET("/templates/{templateID}", { params: { path: { templateID: templateId } } }),
  ]);
  const prefix = e2bBuildTagPrefix(alias);
  const match = tags.find(
    ({ tag, buildId: target }) =>
      target === buildId && tag.startsWith(prefix) && /^[0-9a-f]{24}$/.test(tag.slice(prefix.length)),
  );
  const vm = details.data?.builds.find((entry) => entry.buildID === buildId);
  if (!match || vm?.cpuCount !== resources.cpuCount || vm.memoryMB !== resources.memoryMB || !vm.diskSizeMB)
    throw new Error("E2B build does not match the reviewed VM recipe.");
  return { build_tag: match.tag, vm: { cpu_count: vm.cpuCount, memory_mib: vm.memoryMB, disk_mib: vm.diskSizeMB } };
}

export async function verifyE2bBuild(sandbox: Sandbox, expectedTag: string) {
  // E2B resolves tags at creation. Check what booted before sending any workspace input.
  const actual = await sandbox.files.read(E2B_BUILD_TAG_FILE, { user: "root" });
  if (actual !== expectedTag) throw new Error("E2B started a different build than the pinned Git recipe.");
}

export async function resolveE2bRecipeProvider(
  manifest: WorkloadTemplate,
  connection: ConnectionOpts,
  egressImage?: string | null,
): Promise<E2bRecipeProvider> {
  const { policy } = runtimeTemplateDefinition(manifest);
  if (manifest.spec.profile !== "service" || policy.imagePullSecret || policy.persistence.mounts.length)
    throw new ApiError(
      "template.provider_unsupported",
      "E2B recipes require a service with a public image and fresh storage.",
    );
  if (policy.resources.ephemeralStorage)
    throw new ApiError(
      "template.provider_unsupported",
      "E2B recipes use the VM build's disk size and cannot set ephemeralStorage.",
    );

  const egress = policy.network.mode === "restricted" ? (egressImage ?? undefined) : undefined;
  let buildRecipe: ReturnType<typeof e2bTemplate>;
  try {
    buildRecipe = e2bTemplate({ spec: policy, manifest }, egress, true);
  } catch (error) {
    throw new ApiError("validation.invalid", error instanceof Error ? error.message : "Invalid E2B build settings.");
  }
  const { alias, resources } = buildRecipe;
  try {
    const build = await e2bTemplateBuild(alias, connection);
    if (!build) throw new Error("E2B build is unavailable.");
    const details = await resolveBuildDetails(alias, build, resources, connection);
    return {
      kind: "e2b",
      base_image: E2B_BASE_IMAGE,
      ...details,
      artifact: { kind: "e2b-template", id: build.templateId, build: build.buildId },
      ...(egress ? { egress_image: egress } : {}),
    };
  } catch {
    throw new ApiError("validation.invalid", `E2B build ${alias} is unavailable. Run template:e2b before publishing.`);
  }
}
