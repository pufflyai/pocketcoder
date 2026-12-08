import { expect, test } from "bun:test";
import { WorkspaceActivitySchema } from "@pstdio/pocketcoder-contracts";
import { boundActivityHistory } from "./workspace-activity-history";

test("activity stays within the gateway response budget without losing ready time", () => {
  const steps = Array.from({ length: 42_001 }, (_, index) => ({ time: index * 1000, count: index % 2 }));
  const activity = WorkspaceActivitySchema.parse({
    running: 0,
    peak: 1,
    points: steps,
    byTemplate: [{ template: "example", points: steps }],
  });
  const compact = boundActivityHistory(activity);
  expect(JSON.stringify(compact).length).toBeLessThan(5 * 1024 * 1024);
  expect(compact).toMatchObject({ running: 0, peak: 1, byTemplate: [{ template: "example", points: compact.points }] });
  expect(compact.points[0]?.time).toBe(0);
  expect(compact.points[compact.points.length - 1]).toEqual(steps[steps.length - 1]);
  const readyTime = compact.points.reduce((sum, point, index) => {
    const next = compact.points[index + 1];
    return sum + (next ? point.count * (next.time - point.time) : 0);
  }, 0);
  expect(readyTime).toBeCloseTo(21_000_000);
});

test("a workspace controller may provide aggregate activity without a template breakdown", () => {
  expect(WorkspaceActivitySchema.parse({ running: 0, peak: 0, points: [] })).toEqual({
    running: 0,
    peak: 0,
    points: [],
  });
});
