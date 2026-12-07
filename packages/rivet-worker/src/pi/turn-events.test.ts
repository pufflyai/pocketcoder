import { expect, test } from "bun:test";
import type { Conversation, ConversationId, EntryId, EntryRecord } from "@earendil-works/pi-durable";
import { readTurnEntries } from "./turn-events";

test("an answered turn includes entries from every page of the settled range", async () => {
  const first = 41 as EntryId;
  const last = 44 as EntryId;
  const item = (id: EntryId): EntryRecord => ({ id, conversationId: 1 as ConversationId, kind: "fixture" });
  const entries: Conversation["entries"] = async (range, _limit, cursor) => {
    expect(range).toEqual({ minEntryId: first, maxEntryId: last });
    return cursor ? { items: [item(first)] } : { items: [item(last)], next: { offset: 1 } };
  };
  expect((await readTurnEntries({ entries }, first, last)).map(({ id }) => id)).toEqual([last, first]);
});
