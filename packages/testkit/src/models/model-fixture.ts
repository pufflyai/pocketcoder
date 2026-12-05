// A deterministic OpenAI-compatible model. Asked to write a file and read it back, it answers with a
// write tool call, then a read tool call, then a final message that quotes what the read returned.
// Asked what it was told to write earlier, it answers from the history it was sent. Asked to read a
// file back, it calls read and quotes the result, so a test sees which files a workspace holds.
// Asked to write a file and wait, it writes the file and then never answers, so a test can lose
// the workspace in the middle of a turn whose tool action already ran.

type Message = { role: string; content?: unknown };
type Request = { authorization: string | null; messages: Message[] };

const WRITE = /^Write (\S+) containing: (.+), then read it back\.$/s;
const READ = /^Read (\S+) back\.$/;
const HOLD = /^Write (\S+) containing: (.+), then wait\.$/s;
export const RECALL_PROMPT = "What did I ask you to write earlier?";
export const readBackPrompt = (path: string) => `Read ${path} back.`;
export const holdPrompt = (path: string, content: string) => `Write ${path} containing: ${content}, then wait.`;

function textOf(content: unknown) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("");
}

function reply(messages: Message[]) {
  const last = messages.findLastIndex((message) => message.role === "user");
  // A conversation seeded from the controller's history carries earlier turns before the new message.
  const prompt = textOf(messages[last]?.content).split("\n\nNew message:\n").at(-1) ?? "";
  const results = messages.slice(last + 1).filter((message) => message.role === "tool");
  const write = WRITE.exec(prompt);
  if (write) {
    const [, path, content] = write;
    if (results.length === 0) return toolCall("write", { path, content });
    if (results.length === 1) return toolCall("read", { path });
    return { content: `Read back: ${textOf(results[1]?.content)}` };
  }
  const hold = HOLD.exec(prompt);
  if (hold) {
    if (results.length === 0) return toolCall("write", { path: hold[1], content: hold[2] });
    return "hold" as const;
  }
  const read = READ.exec(prompt);
  if (read) {
    if (results.length === 0) return toolCall("read", { path: read[1] });
    return { content: `Read back: ${textOf(results[0]?.content)}` };
  }
  if (prompt === RECALL_PROMPT) {
    const earlier = JSON.stringify(messages.slice(0, last + 1)).match(/Write (\S+) containing: ([^,]+), then read/);
    return {
      content: earlier ? `You asked me to write ${earlier[1]} containing: ${earlier[2]}` : "No earlier context.",
    };
  }
  return { content: "I only know how to write and read files." };
}

function toolCall(name: string, args: Record<string, unknown>) {
  const call = { index: 0, id: `call_${name}_${crypto.randomUUID().slice(0, 8)}`, type: "function" };
  return { tool_calls: [{ ...call, function: { name, arguments: JSON.stringify(args) } }] };
}

// Keeps the reply open like a model that is still thinking. Comments keep the connection alive.
function heldReply() {
  let timer: ReturnType<typeof setInterval> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      timer = setInterval(() => controller.enqueue(new TextEncoder().encode(": thinking\n\n")), 1000);
    },
    cancel() {
      clearInterval(timer);
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}

export function startModelFixture() {
  const requests: Request[] = [];
  let held = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/chat/completions")
        return new Response("Not found", { status: 404 });
      const body = (await request.json()) as { messages: Message[] };
      requests.push({ authorization: request.headers.get("authorization"), messages: body.messages });
      const answer = reply(body.messages);
      if (answer === "hold") {
        held++;
        return heldReply();
      }
      const delta = { role: "assistant", ...answer };
      const chunk = (choice: unknown, finish: string | null) =>
        `data: ${JSON.stringify({
          id: "chatcmpl-fixture",
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: "fixture",
          choices: [{ index: 0, delta: choice, finish_reason: finish }],
        })}\n\n`;
      const finish = "tool_calls" in delta ? "tool_calls" : "stop";
      return new Response(`${chunk(delta, null)}${chunk({}, finish)}data: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/v1`,
    port: Number(server.port),
    requests,
    // How many held turns reached the model after their write ran: one per executed tool action.
    held: () => held,
    stop: () => server.stop(true),
  };
}
