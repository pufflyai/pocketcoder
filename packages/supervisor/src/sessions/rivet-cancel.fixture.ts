import { appendFile } from "node:fs/promises";

interface AcpRequest {
  id?: number | string;
  method: string;
  params?: { prompt?: { text: string }[] };
}

// Stand in for sandbox-agent at the HTTP boundary so a cancel POST stays open until shutdown.
const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
const waitingForCancel = Promise.withResolvers<void>();
const heldCancel = new Promise<Response>(() => {});
let promptHeld = false;

const server = Bun.serve({
  port,
  hostname: "127.0.0.1",
  async fetch(request) {
    if (new URL(request.url).pathname === "/v1/health") return Response.json({ status: "ok" });
    if (request.method === "GET") {
      return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
    }
    if (request.method === "DELETE") return new Response(null, { status: 204 });

    const { id, method, params } = (await request.json()) as AcpRequest;
    const reply = (result: object) => Response.json({ jsonrpc: "2.0", id, result });
    switch (method) {
      case "initialize":
        return reply({ protocolVersion: 1 });
      case "session/new":
        await appendFile(`${process.env.RIVET_WORKSPACE}/fixture-sessions`, "started\n");
        return reply({ sessionId: crypto.randomUUID() });
      case "session/prompt":
        if (params?.prompt?.[0]?.text === "Hold this prompt") {
          promptHeld = true;
          await Bun.write(`${process.env.RIVET_WORKSPACE}/prompt-held`, "held");
          // Keep the RPC open without keeping the prompt's HTTP POST open.
          return new Response(null, { status: 202 });
        }
        return reply({ stopReason: "end_turn" });
      case "session/cancel":
        waitingForCancel.resolve();
        return heldCancel;
      default:
        return new Response(null, { status: 400 });
    }
  },
});

process.once("SIGTERM", async () => {
  if (promptHeld) await waitingForCancel.promise;
  await server.stop(true);
  // Give the SDK time to receive the socket error before its provider sees the process exit.
  await Bun.sleep(200);
  process.exit();
});
