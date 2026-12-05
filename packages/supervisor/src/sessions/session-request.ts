import { ConversationRequestIdentitySchema, WorkloadAcceptanceSchema } from "@pstdio/pocketcoder-contracts";

// Checks that an accept call names one message turn of one conversation, with inputs it owns.
export function parseSessionRequest(raw: {
  acceptance: unknown;
  conversationIdentity: unknown;
  requestInputIds?: string[];
}) {
  const acceptance = WorkloadAcceptanceSchema.parse(raw.acceptance);
  const identity = ConversationRequestIdentitySchema.parse(raw.conversationIdentity);
  const requestInputs = raw.requestInputIds ?? acceptance.inputs.objects.map((file) => file.fileId);
  if (
    new Set(requestInputs).size !== requestInputs.length ||
    requestInputs.some((id) => !acceptance.inputs.objects.some((file) => file.fileId === id))
  )
    throw new Error("Invalid request input IDs");
  const execution = acceptance.execution;
  const message = acceptance.input.message;
  if (
    execution.owner !== "conversation-request" ||
    execution.requestId !== identity.turn_id ||
    acceptance.operation !== "message" ||
    typeof message !== "string"
  )
    throw new Error("Invalid session request");
  return { acceptance, identity, execution, requestInputs, message };
}
