// Builds the accept body the controller sends for one conversation turn.
import { digestOf, type InputObjectReference } from "@pstdio/pocketcoder-contracts";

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
