import { and, eq, gt, isNull, lte, or, sql } from "drizzle-orm";
import type { DatabaseContext } from "../../database/context";

export function createWorkspaceActivity({ db, tables: { workspaces } }: DatabaseContext) {
  return (principalId: string | null, from: Date, to: Date) =>
    db
      .select({
        template: workspaces.templateName,
        readyAt: sql`${workspaces.readyAt}`.mapWith(workspaces.readyAt),
        terminalAt: workspaces.terminalAt,
      })
      .from(workspaces)
      .where(
        and(
          principalId === null ? undefined : eq(workspaces.principalId, principalId),
          lte(workspaces.readyAt, to),
          or(isNull(workspaces.terminalAt), gt(workspaces.terminalAt, from)),
        ),
      );
}
