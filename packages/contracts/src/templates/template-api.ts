import { z } from "zod";
import { GitTemplateSourceSchema } from "./git-recipe";
import { TemplateManifestSchema } from "./template";
import { WorkloadTemplateSchema } from "./workload-template";

export const GitTemplateRequestSchema = z.strictObject({ git: GitTemplateSourceSchema });
export const TemplatePublishRequestSchema = z.union([
  z.strictObject({ manifest: z.union([TemplateManifestSchema, WorkloadTemplateSchema]) }),
  GitTemplateRequestSchema,
]);

export const TemplateVersionParamsSchema = z.object({
  name: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/),
  version: z.string().min(1).max(256),
});
