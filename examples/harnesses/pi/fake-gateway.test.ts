import { afterEach, describe, expect, test } from "bun:test";
import { PI_FIXTURE_CONTENT, PI_INTERRUPT_PROMPT, startFakePiGateway } from "./fake-gateway";

let gateway: ReturnType<typeof Bun.serve> | undefined;

afterEach(() => {
  gateway?.stop(true);
  gateway = undefined;
});

describe("Pi E2E fake model gateway", () => {
  test.each(["string", "text-parts"])("returns the doctor's token from %s content", async (format) => {
    gateway = startFakePiGateway("test-bearer");
    const token = `pocketcoder-doctor-${crypto.randomUUID()}`;
    const prompt = `Reply with exactly this diagnostic token: ${token}`;
    const content = format === "string" ? prompt : [{ type: "text", text: prompt }];
    const response = await fetch(`http://127.0.0.1:${gateway.port}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-bearer",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        messages: [{ role: "user", content }],
      }),
    });
    expect(await response.json()).toMatchObject({
      choices: [{ message: { content: token }, finish_reason: "stop" }],
    });
  });

  // Rivet replays the controller's history as text in the first prompt of a fresh agent process.
  test("repeats the earlier token from history seeded into the prompt", async () => {
    gateway = startFakePiGateway("test-bearer");
    const token = `pocketcoder-doctor-${crypto.randomUUID()}`;
    const seeded = `Previous conversation:\n${JSON.stringify([{ role: "assistant", content: token }])}\n\nNew message:\nRepeat the earlier diagnostic token.`;
    const response = await fetch(`http://127.0.0.1:${gateway.port}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: "Bearer test-bearer", "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: seeded }] }),
    });
    expect(await response.json()).toMatchObject({ choices: [{ message: { content: token } }] });
  });

  test("answers the new message after a seeded history and without appended instructions", async () => {
    gateway = startFakePiGateway("test-bearer");
    const token = `pocketcoder-doctor-${crypto.randomUUID()}`;
    const seeded = `Previous conversation:\n[]\n\nNew message:\nReply with exactly this diagnostic token: ${token}\n\nTo return a generated file, run: pocketcoder-supervisor session publish-file\nRead the attached files at these read-only paths:\n/run/x`;
    const response = await fetch(`http://127.0.0.1:${gateway.port}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: "Bearer test-bearer", "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: seeded }] }),
    });
    expect(await response.json()).toMatchObject({ choices: [{ message: { content: token } }] });
  });

  test("writes, then publishes a generated file, then reports it", async () => {
    gateway = startFakePiGateway("test-bearer");
    const user = { role: "user", content: "Publish report.txt containing: quarterly numbers" };
    const step = async (messages: unknown[]) => {
      const response = await fetch(`http://127.0.0.1:${gateway?.port}/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: "Bearer test-bearer", "content-type": "application/json" },
        body: JSON.stringify({ messages }),
      });
      return ((await response.json()) as { choices: { message: Record<string, unknown> }[] }).choices[0]?.message;
    };
    const command = (message: Record<string, unknown> | undefined) => {
      const calls = (message?.tool_calls ?? []) as { function: { arguments: string } }[];
      return JSON.parse(calls[0]?.function.arguments ?? "{}");
    };
    expect(command(await step([user]))).toEqual({ path: "/workspace/report.txt", content: "quarterly numbers" });
    expect(command(await step([user, { role: "tool", content: "written" }]))).toEqual({
      command: "pocketcoder-supervisor session publish-file --file /workspace/report.txt --media-type text/plain",
    });
    const done = await step([user, { role: "tool", content: "written" }, { role: "tool", content: "staged" }]);
    expect(done).toMatchObject({ content: "Published report.txt" });
  });

  test("appends one ledger line after a delay with one shell command, then reports it", async () => {
    gateway = startFakePiGateway("test-bearer");
    const user = { role: "user", content: "Append line-1 to ledger.txt after 20 seconds" };
    const step = async (messages: unknown[]) => {
      const response = await fetch(`http://127.0.0.1:${gateway?.port}/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: "Bearer test-bearer", "content-type": "application/json" },
        body: JSON.stringify({ messages }),
      });
      return ((await response.json()) as { choices: { message: Record<string, unknown> }[] }).choices[0]?.message;
    };
    const first = (await step([user]))?.tool_calls as { function: { name: string; arguments: string } }[];
    expect(first[0]?.function.name).toBe("bash");
    expect(JSON.parse(first[0]?.function.arguments ?? "{}")).toEqual({
      command: "sleep 20 && echo line-1 >> /workspace/ledger.txt",
      timeout: 120,
    });
    expect(await step([user, { role: "tool", content: "" }])).toMatchObject({ content: "Appended line-1" });
  });

  test("asks Pi to read the fixture, then returns its contents", async () => {
    gateway = startFakePiGateway("test-bearer");
    const first = await fetch(`http://127.0.0.1:${gateway.port}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-bearer",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "pocketcoder-test",
        stream: true,
        messages: [{ role: "user", content: "read the file" }],
      }),
    });

    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toContain("text/event-stream");
    const firstBody = await first.text();
    expect(firstBody).toContain('"name":"read"');
    expect(firstBody).toContain('\\"path\\":\\"/workspace/test.txt\\"');
    expect(firstBody).toContain('"finish_reason":"tool_calls"');

    const second = await fetch(`http://127.0.0.1:${gateway.port}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-bearer",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "pocketcoder-test",
        stream: true,
        messages: [
          { role: "user", content: "read the file" },
          { role: "tool", content: PI_FIXTURE_CONTENT },
        ],
      }),
    });
    const secondBody = await second.text();
    const streamedText = secondBody
      .split("\n")
      .filter((line) => line.startsWith("data: {") && line.includes('"content"'))
      .map((line) => {
        const chunk = JSON.parse(line.slice(6)) as {
          choices: Array<{ delta: { content?: string } }>;
        };
        return chunk.choices[0]?.delta.content ?? "";
      })
      .join("");
    expect(streamedText).toBe(PI_FIXTURE_CONTENT);
    expect(secondBody).toContain('"finish_reason":"stop"');
    expect(secondBody).toEndWith("data: [DONE]\n\n");
  });

  test("keeps the interrupt prompt's reply open until Pi cancels it", async () => {
    gateway = startFakePiGateway("test-bearer");
    const response = await fetch(`http://127.0.0.1:${gateway.port}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-bearer",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "pocketcoder-test",
        stream: true,
        messages: [{ role: "user", content: PI_INTERRUPT_PROMPT }],
      }),
    });
    const reader = response.body?.getReader();
    if (!reader) throw new Error("expected a streamed reply");
    const decoder = new TextDecoder();
    let received = "";
    const deadline = Date.now() + 2_500;
    while (Date.now() < deadline) {
      const next = await Promise.race([reader.read(), Bun.sleep(deadline - Date.now()).then(() => null)]);
      if (!next) break;
      expect(next.done).toBe(false);
      received += decoder.decode(next.value, { stream: true });
    }

    expect(received).toContain('"content":"Working"');
    expect(received).not.toContain('finish_reason":"stop');
    expect(received).not.toContain("[DONE]");
    await reader.cancel();
  });
});
