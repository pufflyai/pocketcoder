import { z } from "zod";
import { sha256Hex } from "../common/canonical";
import { WorkloadDigestSchema, WorkloadNameSchema } from "./workload-capabilities";

const pinnedText = z
  .strictObject({
    text: z
      .string()
      .min(1)
      .max(16 * 1024)
      .refine((text) => text.isWellFormed(), "Use valid Unicode"),
    digest: WorkloadDigestSchema,
  })
  .refine(({ text, digest }) => `sha256:${sha256Hex(new TextEncoder().encode(text))}` === digest, {
    path: ["digest"],
    message: "Digest does not match the UTF-8 text",
  });

export const AgentContentSchema = z.strictObject({
  instructions: pinnedText.optional(),
  skills: z
    .record(WorkloadNameSchema, pinnedText)
    .refine((skills) => Object.keys(skills).length <= 16, "Use at most 16 skills")
    .optional(),
});
