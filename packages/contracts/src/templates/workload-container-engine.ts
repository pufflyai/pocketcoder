import { z } from "zod";
import { ResourcesSchema } from "./template-alpha-schema";
import { WorkloadBoundSchema } from "./workload-capabilities";

// A CI job's own container engine. `memory` is the engine's limit, beside the job's. `diskBytes`
// is free disk kept for its images, containers and volumes; it sizes the VM disk, it is not a quota.
export const WorkloadContainerEngineSchema = z.strictObject({
  memory: ResourcesSchema.shape.memory,
  diskBytes: WorkloadBoundSchema,
});
export type WorkloadContainerEngine = z.infer<typeof WorkloadContainerEngineSchema>;
