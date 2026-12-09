// Builds the accept body the controller sends for one conversation turn.
import { digestOf, type InputObjectReference } from "@pstdio/pocketcoder-contracts";
import type { SessionProducer } from "@pstdio/pocketcoder-supervisor/embedded";

export function acceptRequest(
  workspaceId: string,
  incarnationId: string,
  message: string,
  conversationId: string = crypto.randomUUID(),
  objects: InputObjectReference[] = [],
) {
  const execution = {
    workspaceId,
    incarnationId,
    owner: "conversation-request" as const,
    requestId: crypto.randomUUID(),
  };
  const inputs = { workspaceId, incarnationId, objects };
  const facts = {
    execution,
    callerPrincipalId: crypto.randomUUID(),
    templateDigest: digestOf("template"),
    adapterDigest: digestOf("adapter"),
    operation: "message",
    input: { message },
    inputs: { ...inputs, digest: digestOf(inputs) },
    bindingSetDigest: digestOf([]),
  };
  return {
    acceptance: { ...facts, fingerprint: digestOf(facts) },
    conversationIdentity: {
      schema: "pocketcoder.conversation/v2" as const,
      authority: "external" as const,
      conversation_id: conversationId,
      request_id: crypto.randomUUID(),
      turn_id: execution.requestId,
      request_fingerprint: digestOf(facts).slice(7),
    },
  };
}

type Outcome = { status: string; finalResponse: string | null };

export async function settled(producer: SessionProducer, request: ReturnType<typeof acceptRequest>) {
  for (const deadline = Date.now() + 20_000; Date.now() < deadline; await Bun.sleep(25)) {
    const snapshot = await producer.lookup(request.acceptance.execution);
    if (snapshot.phase === "terminal" || snapshot.phase === "canceled")
      return { ...snapshot, outcome: snapshot.outcome as Outcome };
  }
  throw new Error("Turn did not finish");
}
