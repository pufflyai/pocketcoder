import type { ExecutionRecord, PriorMessage } from "@pstdio/pocketcoder-contracts";
import type { WorkspaceRow } from "@pstdio/pocketcoder-runtime-contracts";
import { and, asc, eq } from "drizzle-orm";
import type { DatabaseContext, QueryContext } from "../../database/context";
import { operationAdapterCapabilities } from "../workspaces/execution-validation";

export function boundedHistorySeed(messages: PriorMessage[], maxBytes: number) {
  let bytes = 2,
    start = messages.length;
  while (start > 0) {
    const size = Buffer.byteLength(JSON.stringify(messages[start - 1])) + (start < messages.length ? 1 : 0);
    if (bytes + size > maxBytes) break;
    bytes += size;
    start--;
  }
  return { messages: messages.slice(start), trimmed: start > 0 };
}
// Committed history: completed turns only. Interrupted, canceled, failed and lost turns stay
// readable in the session history but never become model context, so a restored agent sees the
// same turns as the last recovery point. `position` is the last completed record's sequence.
export async function sessionHistorySeed(
  context: DatabaseContext,
  tx: QueryContext,
  principalId: string,
  sessionId: string,
  maxBytes: number,
  // Restored compute holds the files of this turn, so its context stops there too.
  throughTurnId?: string,
) {
  const { conversations, conversationRecords } = context.tables;
  const [document] = await tx
    .select()
    .from(conversations)
    .where(and(eq(conversations.principalId, principalId), eq(conversations.conversationId, sessionId)));
  const completed = document
    ? await tx
        .select()
        .from(conversationRecords)
        .where(and(eq(conversationRecords.conversationRef, document.id), eq(conversationRecords.status, "completed")))
        .orderBy(asc(conversationRecords.recordSeq))
    : [];
  const messages: PriorMessage[] = [];
  let restoreEnd = 0;
  for (const { document: record, recordKey } of completed) {
    for (const m of record.messages) {
      if (m.role === "user") messages.push({ role: "user", content: m.content });
    }
    const summaries = record.activities.map((a) => `${a.label}${a.outcome ? `: ${a.outcome}` : ""}`);
    const content = [record.final_response, summaries.length ? `Tool activity: ${summaries.join("; ")}` : ""]
      .filter(Boolean)
      .join("\n");
    if (content) messages.push({ role: "assistant", content });
    if (recordKey === throughTurnId) restoreEnd = messages.length;
  }
  return {
    ...boundedHistorySeed(messages, maxBytes),
    position: completed.at(-1)?.recordSeq ?? 0,
    ...(throughTurnId ? { restoreMessages: boundedHistorySeed(messages.slice(0, restoreEnd), maxBytes).messages } : {}),
  };
}

// Built on every send, not stored with the request: the agent process may have restarted on the
// same compute (after a cancel or a service restart), and only the adapter knows whether its own
// session survived. Adapters with live memory ignore the seed.
export async function managedHistorySeed(
  context: DatabaseContext,
  record: ExecutionRecord,
  workspace: WorkspaceRow,
  maxBytes = 1048576,
  throughTurnId?: string,
) {
  const identity = record.conversationIdentity;
  if (!identity || !operationAdapterCapabilities(workspace, record.acceptance).includes("history-seed")) return null;
  const requests = context.tables.conversationRequests;
  const principalId = record.acceptance.callerPrincipalId;
  const [row] = await context.db
    .select({ managed: requests.managed })
    .from(requests)
    .where(
      and(
        eq(requests.principalId, principalId),
        eq(requests.conversationId, identity.conversation_id),
        eq(requests.requestId, identity.request_id),
      ),
    );
  if (!row?.managed) return null;
  return sessionHistorySeed(context, context.db, principalId, identity.conversation_id, maxBytes, throughTurnId);
}
