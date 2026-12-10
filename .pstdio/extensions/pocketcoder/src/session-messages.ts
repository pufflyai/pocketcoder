import type { ConversationMessageInput, ConversationPart } from "@pstdio/pocketcoder-sdk";
import type { SessionMessage, SessionMessagePart } from "@pstdio/sdk/extensions";

export function sessionMessages(
  messages: ConversationMessageInput[],
  urls: Record<string, string> = {},
): SessionMessage[] {
  return messages
    .filter((message) => message.identity?.fact?.type !== "turn_terminal")
    .map((message, index) => ({
      id: message.message_id,
      role: message.role,
      index,
      createdAt: Date.parse(message.occurred_at),
      parts: (message.parts ?? [{ type: "text", text: message.content }])
        .map((value) => part(value, urls))
        .filter((value) => value !== undefined),
    }))
    .filter((message) => message.parts.length > 0);
}

function part(value: ConversationPart, urls: Record<string, string>): SessionMessagePart | undefined {
  if (value.type === "tool")
    return {
      type: "tool",
      tool: value.name,
      callId: value.call_id,
      status: value.status === "canceled" ? "failed" : value.status,
      state: { status: value.status, input: value.input, output: value.output_text ?? value.output },
    };
  if (value.type === "error") return { type: "error", errorType: "other", message: value.message };
  if (value.type === "file") {
    const url = urls[value.file_id];
    if (url)
      return {
        type: "file",
        fileId: value.file_id,
        filename: value.name,
        mediaType: value.media_type,
        size: value.size_bytes,
        url,
      };
    return { type: "text", text: `File: ${value.name} (${value.size_bytes} bytes)` };
  }
  if (value.type === "text") return value;
}
