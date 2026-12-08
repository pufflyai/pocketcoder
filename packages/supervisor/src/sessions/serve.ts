import {
  type ConversationMessageInput,
  PriorMessageSchema,
  SessionInputGrantSchema,
  WorkloadExecutionReferenceSchema,
} from "@pstdio/pocketcoder-contracts";
import { z } from "zod";
import { echoRunner } from "./echo";
import { fileJournal } from "./journal";
import { piRunner } from "./pi";
import { SessionProducer } from "./producer";
import { rivetRunner } from "./rivet";

const Target = z.object({ execution: WorkloadExecutionReferenceSchema, fingerprint: z.string().optional() });

export function serveSessions(args: string[]) {
  const separator = args.indexOf("--");
  const command = separator < 0 ? [] : args.slice(separator + 1);
  const options = separator < 0 ? args : args.slice(0, separator);
  const adapter = options[0];
  if (adapter !== "echo" && adapter !== "pi" && adapter !== "rivet")
    throw new Error("session serve requires echo, pi, or rivet");
  if (adapter === "pi" && !command.length) throw new Error("Pi requires its native RPC command after --");
  const directory = process.env.POCKETCODER_SESSION_DIRECTORY ?? "/tmp/pocketcoder-sessions";
  const rivet = adapter === "rivet" ? rivetRunner(`${directory}/rivet`) : undefined;
  const runner = rivet?.run ?? (adapter === "echo" ? echoRunner : piRunner(command, `${directory}/pi`));
  const producer = new SessionProducer(fileJournal(`${directory}/requests`), runner, publishMessage);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: Number(process.env.POCKETCODER_SESSION_PORT ?? 3284),
    maxRequestBodySize: 16 * 1024 * 1024,
    fetch: sessionFetch(producer),
  });
  const shutdown = async () => {
    await producer.shutdown();
    await rivet?.close();
    await server.stop(true);
  };
  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
  return server;
}

// A refused request answers 409 with its reason, so the controller can tell it from a lost reply.
export function sessionFetch(producer: SessionProducer) {
  return async (request: Request) => {
    try {
      return await sessionResponse(producer, request);
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 409 });
    }
  };
}

export async function sessionResponse(producer: SessionProducer, request: Request) {
  const path = new URL(request.url).pathname;
  if (path === "/healthz" && request.method === "GET") return Response.json({ status: "ready" });
  if (request.method !== "POST") return new Response("Not found", { status: 404 });
  if (path === "/quiesce") {
    await producer.quiesce();
    return Response.json({ status: "quiesced" });
  }
  const body = await request.json();
  if (path === "/executions/accept")
    return Response.json(
      await producer.accept(
        z
          .object({
            acceptance: z.unknown(),
            conversationIdentity: z.unknown(),
            inputDirectory: z.string().optional(),
            inputGrant: SessionInputGrantSchema.optional(),
            priorMessages: z.array(PriorMessageSchema).optional(),
            restorePriorMessages: z.array(PriorMessageSchema).optional(),
            requestInputIds: z.array(z.uuid()).optional(),
            publicationPolicy: z.unknown().optional(),
            recovery: z.unknown().optional(),
            restore: z.unknown().optional(),
            target: z.unknown().optional(),
          })
          .parse(body),
      ),
    );
  const { execution, fingerprint } = Target.parse(body);
  if (path === "/executions/lookup") return Response.json(await producer.lookup(execution));
  if (!fingerprint) throw new Error("Fingerprint required");
  if (path === "/executions/cancel") return Response.json(await producer.cancel(execution, fingerprint));
  if (path === "/executions/ack") return Response.json(await producer.ack(execution, fingerprint));
  return new Response("Not found", { status: 404 });
}

async function publishMessage(message: ConversationMessageInput) {
  try {
    await Bun.write(Bun.stdout, `POCKETCODER_CONVERSATION ${JSON.stringify(message)}\n`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPIPE") throw error;
    return false;
  }
}
