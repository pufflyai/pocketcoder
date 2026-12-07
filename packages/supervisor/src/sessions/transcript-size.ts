import type { ConversationMessageInput } from "@pstdio/pocketcoder-contracts";

export function finalizedBytes(messages: ConversationMessageInput[]) {
  return Buffer.byteLength(
    JSON.stringify(
      messages.map((message) => ({
        ...message,
        identity: message.identity
          ? { ...message.identity, revision: message.identity.revision + 1 }
          : message.identity,
        parts: message.parts?.map((part) =>
          part.type === "tool" && ["running", "pending"].includes(part.status)
            ? { ...part, status: "completed", ended_at: part.ended_at ?? "2000-01-01T00:00:00.000Z" }
            : part,
        ),
      })),
    ),
  );
}
