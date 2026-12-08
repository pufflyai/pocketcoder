import { z } from "zod";
import { ResourcesSchema } from "./template-alpha-schema";

// A CI job's own container engine. `memory` is the engine's limit, beside the job's. The engine
// shares the VM disk with the job; the deployment sets that disk size.
export const WorkloadContainerEngineSchema = z.strictObject({
  memory: ResourcesSchema.shape.memory.refine(
    (memory) => Number.parseInt(memory, 10) >= (memory.endsWith("Gi") ? 1 : 6),
    "The container engine requires at least 6Mi of memory.",
  ),
});
export type WorkloadContainerEngine = z.infer<typeof WorkloadContainerEngineSchema>;
