import { type ConversationId, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { A2UIMessageSchema } from "@pstdio/pocketcoder-contracts";
import type { SessionRun } from "@pstdio/pocketcoder-supervisor/embedded";
import { z } from "zod";
import type { WorkspaceSandbox } from "../sandbox/agentos-sandbox";
import { publicationPath, readPublication } from "../sandbox/publication";

const A2UIInput = z.strictObject({ message: A2UIMessageSchema });

const FileInput = z.strictObject({
  path: z.string().min(1).max(4096),
  name: z.string().optional(),
  mediaType: z.string(),
  publicationId: z.uuid().optional(),
});

export function sessionTools(
  activeTurns: ReadonlyMap<ConversationId, SessionRun>,
  evaluate: WorkspaceSandbox["evaluate"],
) {
  return defineExtension({
    name: "pocketcoder-session",
    tools: [
      defineTool({
        name: "publish_file",
        description: "Return an immutable copy of a regular file from this session as a downloadable result.",
        parameters: z.toJSONSchema(FileInput),
        executionMode: "sequential",
        async execute(args, { conversationId }) {
          const run = activeTurns.get(conversationId);
          if (!run?.publishFileFrom || !run.publicationPolicy || run.target)
            throw new Error("File publication is unavailable for this request");
          const input = FileInput.parse(args);
          const path = publicationPath(run.identity.conversation_id, run.publicationPolicy.roots, input.path);
          const receipt = await run.publishFileFrom({ ...input, path }, (maxBytes) =>
            readPublication(evaluate, path, maxBytes, run.signal),
          );
          return { output: [{ type: "text", text: JSON.stringify(receipt) }] };
        },
      }),
      defineTool({
        name: "send_a2ui",
        description: "Send one A2UI message object to the client for rendering.",
        parameters: z.toJSONSchema(A2UIInput),
        executionMode: "sequential",
        async execute(args, { conversationId, callId }) {
          const run = activeTurns.get(conversationId);
          if (!run) throw new Error("No request is running");
          run.signal.throwIfAborted();
          const { message } = A2UIInput.parse(args);
          run.emit(`a2ui:${callId}`, "assistant", [{ type: "a2ui", message }]);
          return { output: [{ type: "text", text: "A2UI message sent." }] };
        },
      }),
    ],
  });
}
