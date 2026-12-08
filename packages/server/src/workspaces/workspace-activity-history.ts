import type { WorkspaceActivity } from "@pstdio/pocketcoder-contracts";

type CountPoint = WorkspaceActivity["points"][number];
// The built-in gateway bounds JSON responses. Even with template labels,
// 40,000 points fit within its response limit.
const maxPoints = 40_000;
// This resolution keeps the existing hourly, daily and weekly report boundaries.
const bucketCount = 168;

function averageCounts(points: CountPoint[]) {
  const first = points[0];
  const last = points[points.length - 1];
  if (!first || !last || points.length <= bucketCount + 1) return points;
  const boundary = (index: number) => first.time + Math.round(((last.time - first.time) * index) / bucketCount);
  let indexOfNextPoint = 1;
  let point = first;
  let next = points[indexOfNextPoint];
  const buckets = Array.from({ length: bucketCount }, (_, index) => {
    const time = boundary(index);
    const end = boundary(index + 1);
    let activeTime = 0;
    let start = time;
    while (next && next.time <= end) {
      activeTime += point.count * (next.time - start);
      start = next.time;
      point = next;
      indexOfNextPoint += 1;
      next = points[indexOfNextPoint];
    }
    return { time, count: (activeTime + point.count * (end - start)) / (end - time) };
  });
  return [...buckets, last];
}

function pointCount(activity: WorkspaceActivity) {
  return activity.points.length + (activity.byTemplate ?? []).reduce((count, item) => count + item.points.length, 0);
}

export function boundActivityHistory(activity: WorkspaceActivity): WorkspaceActivity {
  if (pointCount(activity) <= maxPoints) return activity;
  const compact = {
    ...activity,
    points: averageCounts(activity.points),
    byTemplate: activity.byTemplate?.map(({ template, points }) => ({ template, points: averageCounts(points) })),
  };
  if (pointCount(compact) <= maxPoints) return compact;
  return { running: compact.running, peak: compact.peak, points: compact.points };
}
