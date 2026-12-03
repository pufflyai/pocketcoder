import { type ConversationPart, ConversationPartSchema } from "@pstdio/pocketcoder-contracts";
import { z } from "zod";
import type { SessionRun } from "./producer";

const Update = z.object({
  method: z.literal("session/update"),
  params: z.object({
    update: z.object({
      sessionUpdate: z.string(),
      content: z.unknown().optional(),
      toolCallId: z.string().optional(),
      title: z.string().optional(),
      status: z.enum(["pending", "in_progress", "completed", "failed"]).optional(),
      rawInput: z.unknown().optional(),
      rawOutput: z.unknown().optional(),
    }),
  }),
});
const Text = z.object({ type: z.literal("text"), text: z.string() });
type Tool = Extract<ConversationPart, { type: "tool" }>;

export class RivetEvents {
  private text = "";
  private readonly tools = new Map<string, Tool>();
  constructor(private readonly emit: SessionRun["emit"]) {}

  receive(payload: unknown) {
    const event = Update.safeParse(payload);
    if (!event.success) return;
    const update = event.data.params.update;
    if (update.sessionUpdate === "agent_message_chunk") {
      const content = Text.safeParse(update.content);
      if (content.success) {
        this.text = (this.text + content.data.text).slice(0, 256 * 1024);
        this.emit("assistant", "assistant", [{ type: "text", text: this.text }]);
      }
    }
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
    const id = update.toolCallId;
    if (!id) return;
    const previous = this.tools.get(id);
    const status = update.status === "in_progress" ? "running" : update.status;
    const part = ConversationPartSchema.safeParse({
      type: "tool",
      call_id: id,
      name: update.title?.slice(0, 128) || previous?.name || "Tool",
      status: status ?? previous?.status ?? "pending",
      input: update.rawInput ?? previous?.input ?? {},
      output: update.rawOutput ?? previous?.output,
    });
    if (part.success && part.data.type === "tool") {
      this.tools.set(id, part.data);
      this.emit(`tool:${id}`, "tool", [part.data]);
    }
  }

  finalize() {
    if (this.text) this.emit("assistant", "assistant", [{ type: "text", text: this.text }], { type: "final_response" });
  }
}
