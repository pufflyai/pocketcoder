// Turns the Pi entries of one answered input into the producer's conversation messages.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, Cursor, EntryId, EntryRecord } from "@earendil-works/pi-durable";
import type { SessionRun } from "@pstdio/pocketcoder-supervisor/embedded";
import { z } from "zod";

const Json = z.json();
const Block = z.union([
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("toolCall"), id: z.string(), name: z.string(), arguments: Json }),
  z.object({ type: z.string() }),
]);
const Message = z.union([
  z.object({ role: z.literal("assistant"), content: z.array(Block) }),
  z.object({
    role: z.literal("toolResult"),
    toolCallId: z.string(),
    content: z.array(Block),
    isError: z.boolean(),
  }),
  z.object({ role: z.string() }),
]);
const Entry = z.object({ id: z.number(), model: z.array(Message).optional() });

const textOf = (blocks: z.infer<typeof Block>[]) =>
  blocks.map((block) => ("text" in block && typeof block.text === "string" ? block.text : "")).join("");

export async function readTurnEntries(
  conversation: Pick<Conversation, "entries">,
  first: EntryId,
  last: EntryId,
  signal?: AbortSignal,
) {
  const range = { minEntryId: first, maxEntryId: last };
  const entries: EntryRecord[] = [];
  let cursor: Cursor | undefined;
  do {
    signal?.throwIfAborted();
    const page = await conversation.entries(range, 1000, cursor, BACKGROUND_CONTEXT);
    entries.push(...page.items);
    cursor = page.next;
  } while (cursor);
  return entries;
}

export function emitTurn(entries: readonly unknown[], emit: SessionRun["emit"]) {
  const calls = new Map<string, { name: string; input: z.infer<typeof Json> }>();
  let answer = "";
  const ordered = entries.map((entry) => Entry.parse(entry)).sort((a, b) => a.id - b.id);
  for (const message of ordered.flatMap((entry) => entry.model ?? [])) {
    if (message.role === "assistant" && "content" in message) {
      for (const block of message.content)
        if ("id" in block && "name" in block) calls.set(block.id, { name: block.name, input: block.arguments });
      answer = textOf(message.content);
    }
    if (message.role === "toolResult" && "toolCallId" in message) {
      const call = calls.get(message.toolCallId);
      const output = textOf(message.content);
      emit(`tool:${message.toolCallId}`, "tool", [
        {
          type: "tool",
          call_id: message.toolCallId,
          name: call?.name ?? "tool",
          input: call?.input ?? {},
          output_text: output,
          status: message.isError ? "failed" : "completed",
        },
      ]);
    }
  }
  emit("response", "assistant", [{ type: "text", text: answer }], { type: "final_response" });
}
