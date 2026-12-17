import type { ManagedLeaseAuthority, WorkspaceRow } from "@pstdio/pocketcoder-runtime-contracts";
import { and, eq, sql } from "drizzle-orm";
import type { DatabaseContext, Transaction } from "../../database/context";

export async function managedLeaseActive(
  tx: Transaction,
  tables: DatabaseContext["tables"],
  owner: WorkspaceRow,
  authority: ManagedLeaseAuthority | null,
) {
  const { managedSessions: sessions, principals } = tables;
  const ownerScope = eq(sessions.principalId, owner.principalId);
  if (!authority) {
    const [occupant] = await tx
      .select({ id: sessions.sessionId })
      .from(sessions)
      .where(and(ownerScope, sql`${sessions.binding}->>'workspaceId' = ${owner.id}`))
      .limit(1);
    return !occupant;
  }
  if (authority.principalId !== owner.principalId) return false;
  // Every renewal validates authority. Read the bound session by its primary key.
  const [session] = await tx
    .select({ binding: sessions.binding, close: sessions.close, session: sessions.session })
    .from(sessions)
    .where(and(ownerScope, eq(sessions.sessionId, authority.sessionId)));
  const [principal] = await tx
    .select({ disabledAt: principals.disabledAt })
    .from(principals)
    .where(eq(principals.id, authority.principalId));
  return Boolean(
    principal &&
      !principal.disabledAt &&
      session &&
      !session.close &&
      session.session.reasonCode !== "credentials_refused" &&
      session.session.reasonCode !== "yielding_slot" &&
      session.session.state !== "closed" &&
      session.binding?.workspaceId === owner.id &&
      session.binding.generation === authority.generation &&
      session.binding.incarnationId === authority.incarnationId &&
      owner.runtimeRegistration?.incarnationId === authority.incarnationId &&
      session.session.profile === authority.profile &&
      session.session.owner === authority.owner &&
      session.session.group === authority.group,
  );
}
