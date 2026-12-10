import { z } from "zod";

export const SessionInputGrantSchema = z.strictObject({
  url: z.url({ protocol: /^https?$/ }),
  token: z.string().min(1).max(256),
});
export type SessionInputGrant = z.infer<typeof SessionInputGrantSchema>;
