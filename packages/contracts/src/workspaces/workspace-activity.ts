import { z } from "zod";

export const WorkspaceActivityRangeSchema = z.enum(["hour", "day", "week"]);
export type WorkspaceActivityRange = z.infer<typeof WorkspaceActivityRangeSchema>;

const WorkspaceCountSchema = z.object({
  time: z.number().int().nonnegative(),
  count: z.number().nonnegative(),
});

export const WorkspaceActivitySchema = z.object({
  running: z.number().int().nonnegative(),
  peak: z.number().int().nonnegative(),
  points: z.array(WorkspaceCountSchema),
  byTemplate: z.array(z.object({ template: z.string(), points: z.array(WorkspaceCountSchema) })).optional(),
});

export type WorkspaceActivity = z.infer<typeof WorkspaceActivitySchema>;
