import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import {
  hasScope,
  type WorkspaceActivity,
  WorkspaceActivityRangeSchema,
  WorkspaceActivitySchema,
} from "@pstdio/pocketcoder-contracts";
import type { Store } from "@pstdio/pocketcoder-runtime-core";
import { type AppEnv, requireScope } from "../http/middleware";
import { COMMON_ERROR_RESPONSES } from "../http/shared-routes";
import { boundActivityHistory } from "./workspace-activity-history";

const rangeHours = { hour: 1, day: 24, week: 168 };
type ActivityRows = Awaited<ReturnType<Store["readWorkspaceActivity"]>>;

function addDelta(deltas: Map<number, number>, time: number, delta: number) {
  deltas.set(time, (deltas.get(time) ?? 0) + delta);
}

function timeline(deltas: ReadonlyMap<number, number>, from: number, to: number) {
  let count = deltas.get(from) ?? 0;
  const points = [{ time: from, count }];
  let peak = count;
  for (const [time, delta] of [...deltas].sort(([left], [right]) => left - right)) {
    if (time === from) continue;
    count += delta;
    peak = Math.max(peak, count);
    if (time < to && delta !== 0) points.push({ time, count });
  }
  points.push({ time: to, count });
  return { running: count, peak, points };
}

function activityFor(rows: ActivityRows, from: number, to: number): WorkspaceActivity {
  const totals = new Map<number, number>();
  const templates = new Map<string, Map<number, number>>();
  for (const row of rows) {
    const deltas = templates.get(row.template) ?? new Map<number, number>();
    templates.set(row.template, deltas);
    const start = Math.max(row.readyAt.getTime(), from);
    addDelta(totals, start, 1);
    addDelta(deltas, start, 1);
    const stop = row.terminalAt?.getTime();
    if (stop !== undefined && stop <= to) {
      addDelta(totals, stop, -1);
      addDelta(deltas, stop, -1);
    }
  }
  return boundActivityHistory({
    ...timeline(totals, from, to),
    byTemplate: [...templates.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([template, deltas]) => ({ template, points: timeline(deltas, from, to).points })),
  });
}

export function registerWorkspaceActivityRoute(app: OpenAPIHono<AppEnv>, store: Store) {
  app.openapi(
    createRoute({
      method: "get",
      path: "/v1/workspaces/activity",
      operationId: "getWorkspaceActivity",
      tags: ["Workspaces"],
      middleware: [requireScope("workspaces:read")] as const,
      request: { query: z.object({ range: WorkspaceActivityRangeSchema.default("day") }) },
      responses: {
        200: {
          description: "Activity for the caller's workspaces, or for all workspaces with administrative access",
          content: { "application/json": { schema: WorkspaceActivitySchema } },
        },
        ...COMMON_ERROR_RESPONSES,
      },
    }),
    async (c) => {
      const to = Date.now();
      const from = to - rangeHours[c.req.valid("query").range] * 60 * 60 * 1000;
      const principalId = hasScope(c.get("scopes"), "workspaces:activity:all") ? null : c.get("principal").id;
      const rows = await store.readWorkspaceActivity(principalId, new Date(from), new Date(to));
      return c.json(activityFor(rows, from, to), 200);
    },
  );
}
