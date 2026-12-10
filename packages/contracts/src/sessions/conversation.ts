import { z } from "zod";
import { A2UIPartSchema, ConversationPartSchema } from "../conversations/parts";
import { SessionSchema } from "./profile";
import { RequestSchema } from "./request";

export const SessionMessageSchema = z.object({
  messageId: z.string(),
  requestId: z.uuid(),
  turnId: z.uuid(),
  role: z.enum(["user", "assistant", "tool", "system"]),
  parts: z.array(ConversationPartSchema),
  final: z.boolean(),
  occurredAt: z.iso.datetime(),
});
export type SessionMessage = z.infer<typeof SessionMessageSchema>;
// The completed turn whose saved files a session restores from on new compute.
export const SessionRecoveryPointSchema = z.object({
  turnId: z.uuid(),
  committedAt: z.iso.datetime(),
});
export const SessionConversationSchema = z.object({
  session: SessionSchema.pick({ state: true, reasonCode: true }),
  recoveryPoint: SessionRecoveryPointSchema.nullable(),
  requests: z.array(RequestSchema),
  messages: z.array(SessionMessageSchema),
  cursor: z.string(),
  reset: z.boolean(),
});
export type SessionConversation = z.infer<typeof SessionConversationSchema>;

export const SessionA2UIPageSchema = z.object({
  cursor: z.string(),
  messages: z.array(SessionMessageSchema.extend({ parts: z.array(A2UIPartSchema).min(1) })),
});
export type SessionA2UIPage = z.infer<typeof SessionA2UIPageSchema>;
