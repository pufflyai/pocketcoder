import { ApiError, type managed } from "@pstdio/pocketcoder-contracts";
import type { streamSSE } from "hono/streaming";

type Stream = Parameters<Parameters<typeof streamSSE>[1]>[0];
type Read = (after?: string) => Promise<managed.SessionConversation>;

export async function streamA2UI(sse: Stream, first: managed.SessionConversation, read: Read, pollMs: number) {
  // A turn arrives first through the live feed and again when it commits to history.
  const seenLive = new Set<string>();
  let page = first;
  let keepalive = Date.now() + 15000;
  while (!sse.aborted && !sse.closed) {
    const messages = page.messages.flatMap((message) => {
      if (message.final && seenLive.delete(message.messageId)) return [];
      if (seenLive.has(message.messageId)) return [];
      const parts = message.parts.filter((part) => part.type === "a2ui");
      if (!parts.length) return [];
      if (!message.final) seenLive.add(message.messageId);
      return [{ ...message, parts }];
    });
    if (messages.length) {
      await sse.writeSSE({ event: "a2ui", id: page.cursor, data: JSON.stringify({ cursor: page.cursor, messages }) });
      keepalive = Date.now() + 15000;
    } else if (Date.now() >= keepalive) {
      await sse.writeSSE({ event: "keepalive", data: "{}" });
      keepalive = Date.now() + 15000;
    }
    await sse.sleep(pollMs);
    if (sse.aborted || sse.closed) return;
    try {
      page = await read(page.cursor);
    } catch (error) {
      const code = error instanceof ApiError ? error.code : "internal.error";
      await sse.writeSSE({ event: "error", data: JSON.stringify({ code }) });
      return;
    }
  }
}
