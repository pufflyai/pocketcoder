// Deterministic OpenAI Chat Completions-compatible gateway for the local Pi
// E2E. It asks the real remote Pi agent to use its read tool, then returns the
// fixture contents after Pi supplies the tool result.

import { toolPromptReply } from "./tool-prompts";

export const PI_FIXTURE_CONTENT = "PocketCoder remote workspace fixture: ORBIT-7319";

// The interrupt E2E sends this prompt. Its reply never finishes, so the turn
// only ends when PocketCoder interrupts Pi and Pi cancels the request.
export const PI_INTERRUPT_PROMPT = "Keep working until you are interrupted.";

const EVENT_STREAM_HEADERS = {
  "content-type": "text/event-stream",
  "cache-control": "no-cache",
  connection: "keep-alive",
};

interface ChatMessage {
  role?: string;
  content?: string | Array<{ type: string; text?: string }>;
}

export interface ChatRequest {
  model?: string;
  stream?: boolean;
  messages?: ChatMessage[];
}

// This turn's tool results, oldest first.
function turnResults(body: ChatRequest) {
  const messages = body.messages ?? [];
  const lastUser = messages.findLastIndex((message) => message.role === "user");
  return messages
    .slice(lastUser + 1)
    .filter((message) => message.role === "tool")
    .map((message) => textOf(message.content));
}

// Only this turn counts: a session's earlier turns also carry tool results.
function hasToolResult(body: ChatRequest): boolean {
  const messages = body.messages ?? [];
  const lastUser = messages.findLastIndex((message) => message.role === "user");
  return messages.slice(lastUser + 1).some((message) => message.role === "tool");
}

function lastUserPrompt(body: ChatRequest): string {
  const content = body.messages?.findLast((message) => message.role === "user")?.content;
  const prompt =
    typeof content === "string"
      ? content
      : content
          ?.filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("");
  // Rivet seeds a fresh agent process with earlier turns before the new message. Producers
  // append publication instructions and input file lists after it.
  const request = prompt?.split("\n\nNew message:\n").at(-1) ?? "";
  return (
    request
      .split(/\n+(?:Attached files|To return a generated file|Read the attached files|Read these immutable)/)[0]
      ?.trim() ?? ""
  );
}

// The managed producer tells Pi where returned files go; the fixture reads it back from there.
const OUTPUT_DIR = /Save every file you want to return to the user in (\S+)\. /;
const WRITE_PROMPT = /^Write (\S+) containing: (.+)$/s;
const WRITE_READ_PROMPT = /^Write (\S+) containing: (.+), then read it back\.$/s;
const PUBLISH_PROMPT = /^Publish (\S+) containing: (.+)$/s;
// A side effect that takes a while, so a check can restart the controller in the middle of it
// and then count the appended lines to prove the command ran once.
const APPEND_PROMPT = /^Append (\S+) to (\S+) after (\d+) seconds$/;
// Reads a file and quotes the result, so a check sees which files a workspace holds.
const READ_PROMPT = /^Read (\S+) back\.$/;
// Writes a file and then never answers, so a check can lose the workspace in the middle of a
// turn whose tool action already ran.
const HOLD_PROMPT = /^Write (\S+) containing: (.+), then wait\.$/s;
export const RECALL_PROMPT = "What did I ask you to write earlier?";
export const readBackPrompt = (path: string) => `Read ${path} back.`;
export const holdPrompt = (path: string, content: string) => `Write ${path} containing: ${content}, then wait.`;

function textOf(content: ChatMessage["content"]) {
  return typeof content === "string" ? content : (content?.map((part) => part.text ?? "").join("") ?? "");
}

function toolCall(id: string, name: string, args: Record<string, unknown>) {
  const call = { index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } };
  return { delta: { role: "assistant", tool_calls: [call] }, finishReason: "tool_calls" as const };
}

// Writes the file, publishes it with the installed command, then reports it.
function publishCompletion(body: ChatRequest, name: string, text: string) {
  const messages = body.messages ?? [];
  const done = messages.slice(messages.findLastIndex((message) => message.role === "user") + 1);
  const results = done.filter((message) => message.role === "tool").length;
  // Relative to the agent's working directory, which holds the session's files.
  const path = name;
  if (results === 0) return toolCall("call_write_output", "write", { path, content: text });
  if (results === 1)
    return toolCall("call_publish_output", "bash", {
      command: `pocketcoder-supervisor session publish-file --file ${path} --media-type text/plain`,
    });
  return { delta: { role: "assistant", content: `Published ${name}` }, finishReason: "stop" as const };
}

// Writes the file, reads it back, then quotes what the read returned.
function writeReadCompletion(body: ChatRequest, path: string, text: string) {
  const messages = body.messages ?? [];
  const results = messages.slice(messages.findLastIndex((message) => message.role === "user") + 1);
  const read = results.filter((message) => message.role === "tool");
  if (read.length === 0) return toolCall("call_write_file", "write", { path, content: text });
  if (read.length === 1) return toolCall("call_read_file", "read", { path });
  return {
    delta: { role: "assistant", content: `Read back: ${textOf(read[1]?.content)}` },
    finishReason: "stop" as const,
  };
}

function writeCompletion(body: ChatRequest, name: string, text: string) {
  if (hasToolResult(body))
    return { delta: { role: "assistant", content: `Saved ${name}` }, finishReason: "stop" as const };
  const system = body.messages?.find((message) => message.role === "system" || message.role === "developer");
  const directory = OUTPUT_DIR.exec(textOf(system?.content))?.[1];
  const path = directory ? `${directory}/${name}` : name;
  const call = { name: "write", arguments: JSON.stringify({ path, content: text }) };
  return {
    delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_write_output", type: "function", function: call }] },
    finishReason: "tool_calls" as const,
  };
}

// Prompts of the recovery checks: what a workspace still holds and remembers after it moves.
function recoveryCompletion(body: ChatRequest, asked: string) {
  const hold = HOLD_PROMPT.exec(asked);
  if (hold) return toolCall("call_write_held", "write", { path: hold[1], content: hold[2] });
  const read = READ_PROMPT.exec(asked);
  if (read) {
    if (!hasToolResult(body)) return toolCall("call_read_back", "read", { path: read[1] });
    const result = (body.messages ?? []).findLast((message) => message.role === "tool");
    return {
      delta: { role: "assistant", content: `Read back: ${textOf(result?.content)}` },
      finishReason: "stop" as const,
    };
  }
  if (asked !== RECALL_PROMPT) return undefined;
  // Earlier turns arrive as messages, or as text seeded into the new message after a restore.
  const earlier = JSON.stringify(body.messages ?? []).match(/Write (\S+) containing: ([^,]+), then read/);
  const content = earlier ? `You asked me to write ${earlier[1]} containing: ${earlier[2]}` : "No earlier context.";
  return { delta: { role: "assistant", content }, finishReason: "stop" as const };
}

function completion(body: ChatRequest): {
  delta: Record<string, unknown>;
  finishReason: "stop" | "tool_calls";
} {
  if (lastUserPrompt(body) === "Repeat the earlier diagnostic token.") {
    // Pi keeps earlier turns as messages; Rivet seeds them as text into a fresh process's first prompt.
    const previous = (body.messages ?? [])
      .flatMap((m) => textOf(m.content).match(/pocketcoder-doctor-[\da-f-]{36}/g) ?? [])
      .at(-1);
    return { delta: { role: "assistant", content: previous ?? "No earlier context." }, finishReason: "stop" };
  }
  const asked = lastUserPrompt(body);
  const recovery = recoveryCompletion(body, asked);
  if (recovery) return recovery;
  const tool = toolPromptReply(asked, turnResults(body));
  if (tool && "call" in tool) return toolCall(`call_${tool.call.name}`, tool.call.name, tool.call.args);
  if (tool) return { delta: { role: "assistant", content: tool.content }, finishReason: "stop" };
  const publish = PUBLISH_PROMPT.exec(asked);
  if (publish?.[1] && publish[2]) return publishCompletion(body, publish[1], publish[2]);
  const append = APPEND_PROMPT.exec(asked);
  if (append) {
    const [, line, file, seconds] = append;
    if (hasToolResult(body)) return { delta: { role: "assistant", content: `Appended ${line}` }, finishReason: "stop" };
    return toolCall("call_append_line", "bash", {
      command: `sleep ${seconds} && echo ${line} >> ${file}`,
      timeout: 120,
    });
  }
  const writeRead = WRITE_READ_PROMPT.exec(asked);
  if (writeRead?.[1] && writeRead[2]) return writeReadCompletion(body, writeRead[1], writeRead[2]);
  const write = WRITE_PROMPT.exec(asked);
  if (write?.[1] && write[2]) return writeCompletion(body, write[1], write[2]);
  const token = /^Reply with exactly this diagnostic token: (pocketcoder-doctor-[\da-f-]+)$/.exec(
    lastUserPrompt(body),
  )?.[1];
  if (token) {
    return { delta: { role: "assistant", content: token }, finishReason: "stop" };
  }
  if (hasToolResult(body)) {
    return {
      delta: { role: "assistant", content: PI_FIXTURE_CONTENT },
      finishReason: "stop",
    };
  }
  return {
    delta: {
      role: "assistant",
      tool_calls: [
        {
          index: 0,
          id: "call_read_fixture",
          type: "function",
          function: {
            name: "read",
            arguments: JSON.stringify({ path: "/workspace/test.txt" }),
          },
        },
      ],
    },
    finishReason: "tool_calls",
  };
}

function streamingDeltas(delta: Record<string, unknown>): Record<string, unknown>[] {
  if (typeof delta.content !== "string" || delta.content.length < 2) return [delta];
  const midpoint = Math.ceil(delta.content.length / 2);
  const { content, ...metadata } = delta;
  return [{ ...metadata, content: content.slice(0, midpoint) }, { content: content.slice(midpoint) }];
}

// Streams one chunk, then keeps the reply open like a model that is still
// working. Comments keep the idle connection from timing out.
function heldReply(model: string, created: number): Response {
  const chunk = {
    id: "chatcmpl-pocketcoder",
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta: { role: "assistant", content: "Working" }, finish_reason: null }],
  };
  const encoder = new TextEncoder();
  let timer: ReturnType<typeof setInterval> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
      timer = setInterval(() => controller.enqueue(encoder.encode(": working\n\n")), 1000);
    },
    cancel() {
      clearInterval(timer);
    },
  });
  return new Response(stream, { headers: EVENT_STREAM_HEADERS });
}

// How many held turns reached the model after their write ran: one per executed tool action.
export function heldTurns(requests: ChatRequest[]) {
  return requests.filter((body) => HOLD_PROMPT.test(lastUserPrompt(body)) && hasToolResult(body)).length;
}

// How many turns started with this prompt: a turn's later calls carry its tool results.
export function turnStarts(requests: ChatRequest[], prompt: string) {
  return requests.filter((body) => lastUserPrompt(body) === prompt && !hasToolResult(body)).length;
}

// `observe` sees every authorized completion request, so tests can count model calls.
export function startFakePiGateway(
  expectedBearer?: string,
  observe?: (body: ChatRequest) => void,
): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    hostname: "0.0.0.0",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/health") {
        return Response.json({ ok: true });
      }
      if (request.method !== "POST" || url.pathname !== "/v1/chat/completions") {
        return new Response("not found", { status: 404 });
      }
      if (expectedBearer && request.headers.get("authorization") !== `Bearer ${expectedBearer}`) {
        return new Response("unauthorized", { status: 401 });
      }
      const body = (await request.json()) as ChatRequest;
      observe?.(body);
      const model = body.model ?? "pocketcoder-test";
      const created = Math.floor(Date.now() / 1000);
      const prompt = lastUserPrompt(body);
      const held = prompt.startsWith(PI_INTERRUPT_PROMPT) || (HOLD_PROMPT.test(prompt) && hasToolResult(body));
      if (body.stream && held) return heldReply(model, created);
      const next = completion(body);
      if (!body.stream) {
        return Response.json({
          id: "chatcmpl-pocketcoder",
          object: "chat.completion",
          created,
          model,
          choices: [
            {
              index: 0,
              message: next.delta,
              finish_reason: next.finishReason,
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 4, total_tokens: 5 },
        });
      }
      const deltas = streamingDeltas(next.delta);
      const chunks = [
        ...deltas.map((delta) => ({
          id: "chatcmpl-pocketcoder",
          object: "chat.completion.chunk",
          created,
          model,
          choices: [
            {
              index: 0,
              delta,
              finish_reason: null,
            },
          ],
        })),
        {
          id: "chatcmpl-pocketcoder",
          object: "chat.completion.chunk",
          created,
          model,
          choices: [{ index: 0, delta: {}, finish_reason: next.finishReason }],
          usage: { prompt_tokens: 1, completion_tokens: 4, total_tokens: 5 },
        },
      ];
      const payloads = [...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`), "data: [DONE]\n\n"];
      let canceled = false;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          void (async () => {
            for (const [index, payload] of payloads.entries()) {
              if (index > 0) await Bun.sleep(350);
              if (canceled) return;
              controller.enqueue(new TextEncoder().encode(payload));
            }
            if (!canceled) controller.close();
          })();
        },
        cancel() {
          canceled = true;
        },
      });
      return new Response(stream, { headers: EVENT_STREAM_HEADERS });
    },
  });
}
