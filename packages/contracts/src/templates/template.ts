import { z } from "zod";
import { canonicalJson, digestOf } from "../common/canonical";
import { parseDurationMs } from "../common/duration";
import { GitTemplateRecipeSchema } from "./git-recipe";
import { templateServices } from "./template-runtime";
import {
  type RuntimeTemplatePolicy,
  RuntimeTemplatePolicySchema,
  ServiceSchema,
  type TemplateManifest,
  TemplateManifestBaseSchema,
  type TemplateService,
  type TemplateServiceRoute,
  type TimeoutsSchema,
} from "./template-schema";
import { validateTemplateSpec } from "./template-validation";
import { runtimeTemplateDefinition } from "./workload-policy";

export { templateServices } from "./template-runtime";
export {
  type CheckpointHook,
  CheckpointHookSchema,
  DurationSchema,
  type Harness,
  HarnessSchema,
  ResourcesSchema,
  type RuntimeTemplatePolicy,
  RuntimeTemplatePolicySchema,
  SecuritySchema,
  ServiceRouteSchema,
  ServiceSchema,
  type SetupStep,
  SetupStepSchema,
  type SourceSpec,
  SourceSpecSchema,
  secretMountPath,
  type TemplateManifest,
  type TemplateService,
  type TemplateServiceRoute,
  type TemplateSpec,
  TemplateSpecSchema,
  type Terminal,
  TerminalSchema,
  TimeoutsSchema,
} from "./template-schema";
export { isNormalizedPath } from "./template-validation";

export const TemplateManifestSchema = TemplateManifestBaseSchema.superRefine((manifest, ctx) => {
  validateTemplateSpec(manifest.spec, ctx);
});

export interface ParsedTemplate {
  manifest: TemplateManifest;
  digest: string;
  canonical: string;
}

// Parse and normalize a manifest, computing its canonical digest. Content
// under an existing (name, version) may never change; the digest detects it.
export function parseTemplateManifest(input: unknown): ParsedTemplate {
  const manifest = TemplateManifestSchema.parse(input);
  const canonical = canonicalJson(manifest);
  return { manifest, digest: digestOf(manifest), canonical };
}

// The immutable snapshot stored on each workspace row. It contains everything
// the lifecycle, relay, and supervisor need, and nothing secret.
export interface TemplateSnapshot {
  name: string;
  version: string;
  digest: string;
  spec: RuntimeTemplatePolicy;
  manifest?: import("./workload-template").WorkloadTemplate;
  services?: Record<string, TemplateService>;
}

export function normalizeTemplateSnapshot(snapshot: TemplateSnapshot): TemplateSnapshot {
  if ("format" in snapshot && snapshot.format !== "pocketcoder.dev/v1alpha1") {
    throw new Error(`unsupported immutable snapshot format for the alpha runtime: ${String(snapshot.format)}`);
  }
  if (snapshot.manifest) {
    const parsed = runtimeTemplateDefinition(snapshot.manifest);
    if (
      parsed.digest !== snapshot.digest ||
      parsed.manifest.metadata.name !== snapshot.name ||
      parsed.manifest.spec.version !== snapshot.version
    )
      throw new Error("Workload snapshot identity mismatch");
    const recipe = snapshot.spec?.recipe;
    const spec = recipe ? { ...parsed.policy, recipe: GitTemplateRecipeSchema.parse(recipe) } : parsed.policy;
    return { ...snapshot, spec, services: templateServices(spec) };
  }
  return {
    ...snapshot,
    spec: RuntimeTemplatePolicySchema.parse(snapshot.spec),
    ...(snapshot.services ? { services: z.record(z.string(), ServiceSchema).parse(snapshot.services) } : {}),
  };
}

export function snapshotOf(parsed: ParsedTemplate): TemplateSnapshot {
  return {
    name: parsed.manifest.metadata.name,
    version: parsed.manifest.spec.version,
    digest: parsed.digest,
    spec: parsed.manifest.spec,
    services: templateServices(parsed.manifest.spec),
  };
}

export function snapshotServices(snapshot: TemplateSnapshot): Record<string, TemplateService> {
  return snapshot.services ?? templateServices(snapshot.spec);
}

export function timeoutMs(snapshot: TemplateSnapshot, key: keyof z.infer<typeof TimeoutsSchema>) {
  return parseDurationMs(snapshot.spec.timeouts[key]);
}

// Finds the exact declared route for a relay request, or null.
export function findRoute(
  snapshot: TemplateSnapshot,
  service: string,
  method: string,
  path: string,
): { service: TemplateService; route: TemplateServiceRoute } | null {
  const foundService = snapshotServices(snapshot)[service];
  if (!foundService) return null;
  const route = foundService.routes.find((candidate) => candidate.method === method && candidate.path === path);
  if (!route) return null;
  return { service: foundService, route };
}
