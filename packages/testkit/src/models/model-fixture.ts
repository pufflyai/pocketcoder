// A deterministic OpenAI-compatible model. Asked to write a file and read it back, it answers with a
// write tool call, then a read tool call, then a final message that quotes what the read returned.
// Asked what it was told to write earlier, it answers from the history it was sent. Asked to read a
// file back, it calls read and quotes the result, so a test sees which files a workspace holds.
// Asked to run a command, it calls bash and quotes the output.

type Message = { role: string; content?: unknown };
type Request = { authorization: string | null; messages: Message[] };

const WRITE = /^Write (\S+) containing: (.+), then read it back\.$/s;
const READ = /^Read (\S+) back\.$/;
const RUN = /^Run `(.+)`\.$/s;
export const RECALL_PROMPT = "What did I ask you to write earlier?";
export const readBackPrompt = (path: string) => `Read ${path} back.`;
export const runPrompt = (command: string) => `Run \`${command}\`.`;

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
  const read = READ.exec(prompt);
  if (read) {
    if (results.length === 0) return toolCall("read", { path: read[1] });
    return { content: `Read back: ${textOf(results[0]?.content)}` };
  }
  const run = RUN.exec(prompt);
  if (run) {
    if (results.length === 0) return toolCall("bash", { command: run[1] });
    return { content: `Ran: ${textOf(results[0]?.content)}` };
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

export function startModelFixture(
  scriptedReply?: (
    messages: Message[],
  ) => { content: string } | { tool: string; args: Record<string, unknown> } | undefined,
) {
  const requests: Request[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/chat/completions")
        return new Response("Not found", { status: 404 });
      const body = (await request.json()) as { messages: Message[] };
      requests.push({ authorization: request.headers.get("authorization"), messages: body.messages });
      const scripted = scriptedReply?.(body.messages);
      const response =
        scripted && "tool" in scripted ? toolCall(scripted.tool, scripted.args) : (scripted ?? reply(body.messages));
      const delta = { role: "assistant", ...response };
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
    stop: () => server.stop(true),
  };
}
