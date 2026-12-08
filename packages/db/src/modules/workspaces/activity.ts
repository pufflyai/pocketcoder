import { ACTIVE_WORKSPACE_STATES } from "@pstdio/pocketcoder-contracts";
import { and, count, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import type { DatabaseContext } from "../../database/context";

export function createWorkspaceActivity({
  db,
  tables: { workspaces, workspaceStateHistory: history },
}: DatabaseContext) {
  return async (principalId: string | null, since: Date) => {
    const owner = principalId === null ? undefined : eq(workspaces.principalId, principalId);
    const active = [...ACTIVE_WORKSPACE_STATES];
    const from = sql`coalesce(${inArray(history.fromState, active)}, false)::int`;
    const to = sql`(${inArray(history.toState, active)})::int`;
    const delta = sql`${to} - ${from}`;

    // Read the current counts and history in one snapshot so a concurrent
    // transition appears in both or neither.
    return db
      .select({
        template: workspaces.templateName,
        time: sql`null::timestamptz`.mapWith(history.occurredAt).as("time"),
        count: count().as("count"),
      })
      .from(workspaces)
      .where(and(owner, inArray(workspaces.state, active)))
      .groupBy(workspaces.templateName)
      .unionAll(
        db
          .select({
            template: workspaces.templateName,
            time: history.occurredAt,
            count: sql<number>`sum(${delta})`.mapWith(Number).as("count"),
          })
          .from(history)
          .innerJoin(workspaces, eq(workspaces.id, history.workspaceId))
          .where(
            and(
              owner,
              or(isNull(workspaces.terminalAt), gt(workspaces.terminalAt, since)),
              gt(history.occurredAt, since),
              sql`${delta} <> 0`,
            ),
          )
          .groupBy(workspaces.templateName, history.occurredAt),
      );
  };
}
