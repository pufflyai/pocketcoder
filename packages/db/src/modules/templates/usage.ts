import { managed } from "@pstdio/pocketcoder-contracts";
import type { TemplateStore } from "@pstdio/pocketcoder-runtime-contracts";
import { and, asc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { DatabaseContext } from "../../database/context";

export function createTemplateUsage({ db, tables }: DatabaseContext): TemplateStore["listTemplateUsage"] {
  const { workspaces, managedProfiles, managedSessions } = tables;
  return async (principalId, template, { kind, templateNames, after, limit }) => {
    if (kind === "workload") {
      const rows = await db
        .select({ id: workspaces.id, state: workspaces.state })
        .from(workspaces)
        .where(
          and(
            eq(workspaces.principalId, principalId),
            eq(workspaces.templateId, template.id),
            isNull(sql`${workspaces.metadata} -> ${managed.MANAGED_SESSION_METADATA}`),
            after ? gt(workspaces.id, after) : undefined,
          ),
        )
        .orderBy(asc(workspaces.id))
        .limit(limit);
      return rows.map((row) => ({ ...row, kind }));
    }

    // A session waiting for compute can still own a placement pinned to this version.
    const rows = await db
      .select({ id: managedSessions.sessionId, session: managedSessions.session })
      .from(managedSessions)
      .innerJoin(
        managedProfiles,
        and(
          eq(managedProfiles.principalId, managedSessions.principalId),
          eq(managedProfiles.name, sql`${managedSessions.session} ->> 'profile'`),
        ),
      )
      .leftJoin(
        workspaces,
        and(
          eq(workspaces.principalId, managedSessions.principalId),
          eq(workspaces.id, sql`(${managedSessions.binding} ->> 'workspaceId')::uuid`),
        ),
      )
      .where(
        and(
          eq(managedSessions.principalId, principalId),
          templateNames.includes("*") ? undefined : inArray(managedProfiles.template, templateNames),
          isNull(managedSessions.purge),
          sql`coalesce(${workspaces.templateDigest}, ${managedSessions.placement} ->> 'templateDigest') = ${template.digest}`,
          after ? gt(managedSessions.sessionId, after) : undefined,
        ),
      )
      .orderBy(asc(managedSessions.sessionId))
      .limit(limit);
    return rows.map(({ id, session }) => ({ id, kind, state: session.state }));
  };
}
