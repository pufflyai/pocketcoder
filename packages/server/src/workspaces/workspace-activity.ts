import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { hasScope, WorkspaceActivityRangeSchema, WorkspaceActivitySchema } from "@pstdio/pocketcoder-contracts";
import type { Store } from "@pstdio/pocketcoder-runtime-core";
import { type AppEnv, requireScope } from "../http/middleware";
import { COMMON_ERROR_RESPONSES } from "../http/shared-routes";

const rangeHours = { hour: 1, day: 24, week: 168 };
type ActivityRows = Awaited<ReturnType<Store["readWorkspaceActivity"]>>;

function addDelta(deltas: Map<number, number>, time: number, delta: number) {
  deltas.set(time, (deltas.get(time) ?? 0) + delta);
}

function timeline(current: number, deltas: ReadonlyMap<number, number>, from: number, to: number) {
  let count = current;
  for (const delta of deltas.values()) count -= delta;
  const points = [{ time: from, count }];
  let peak = count;
  for (const [time, delta] of [...deltas].sort(([left], [right]) => left - right)) {
    if (time > to) break;
    count += delta;
    peak = Math.max(peak, count);
    if (time < to && delta !== 0) points.push({ time, count });
  }
  points.push({ time: to, count });
  return { running: count, peak, points };
}

function activityFor(rows: ActivityRows, from: number, to: number) {
  const totals = new Map<number, number>();
  const templates = new Map<string, { current: number; deltas: Map<number, number> }>();
  let current = 0;
  for (const row of rows) {
    const activity = templates.get(row.template) ?? { current: 0, deltas: new Map<number, number>() };
    templates.set(row.template, activity);
    if (row.time === null) {
      current += row.count;
      activity.current += row.count;
    } else {
      const time = row.time.getTime();
      addDelta(totals, time, row.count);
      addDelta(activity.deltas, time, row.count);
    }
  }
  return {
    ...timeline(current, totals, from, to),
    byTemplate: [...templates.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([template, value]) => ({ template, points: timeline(value.current, value.deltas, from, to).points })),
  };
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
      return c.json(activityFor(await store.readWorkspaceActivity(principalId, new Date(from)), from, to), 200);
    },
  );
}
