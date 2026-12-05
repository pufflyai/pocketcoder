import { z } from "zod";

// Operations a workspace provider can lack. A request for one gets `operation.unsupported`.
export const ProviderOperationSchema = z.enum(["attachments", "previews", "terminals", "displays"]);
export type ProviderOperation = z.infer<typeof ProviderOperationSchema>;

// One controller runs one provider, so every template in its catalog shares these.
export const TemplateProviderSchema = z.object({
  kind: z.string(),
  unsupportedOperations: z.array(ProviderOperationSchema),
});
