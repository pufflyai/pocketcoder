import { expect, test } from "bun:test";
import { RivetEvents } from "./rivet-events";

test("combines Rivet text updates and records the provider's explicit final response", () => {
  const messages: unknown[] = [];
  const events = new RivetEvents((...message) => messages.push(message));
  for (const text of ["hello", " there"])
    events.receive({
      method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
    });
  events.finalize();
  expect(messages).toEqual([
    ["assistant", "assistant", [{ type: "text", text: "hello" }]],
    ["assistant", "assistant", [{ type: "text", text: "hello there" }]],
    ["assistant", "assistant", [{ type: "text", text: "hello there" }], { type: "final_response" }],
  ]);
});

test("keeps one tool identity as a Rivet call moves from running to completed", () => {
  const messages: unknown[] = [];
  const events = new RivetEvents((...message) => messages.push(message));
  events.receive({
    method: "session/update",
    params: {
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "read-1",
        title: "Read",
        status: "in_progress",
        rawInput: { path: "notes.txt" },
      },
    },
  });
  events.receive({
    method: "session/update",
    params: {
      update: { sessionUpdate: "tool_call_update", toolCallId: "read-1", status: "completed", rawOutput: "notes" },
    },
  });
  expect(messages).toMatchObject([
    ["tool:read-1", "tool", [{ type: "tool", call_id: "read-1", name: "Read", status: "running" }]],
    ["tool:read-1", "tool", [{ type: "tool", call_id: "read-1", name: "Read", status: "completed", output: "notes" }]],
  ]);
});
