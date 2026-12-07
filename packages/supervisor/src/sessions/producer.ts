import {
  type ConversationFact,
  type ConversationMessageInput,
  ConversationMessageInputSchema,
  type ConversationPart,
  type ConversationRequestIdentity,
  ConversationRequestIdentitySchema,
  canonicalJson,
  digestOf,
  NATIVE_PUBLICATION_TRANSCRIPT_BYTES,
  type NativePublicationPolicy,
  NativePublicationPolicySchema,
  type PriorMessage,
  PriorMessageSchema,
  ProducerObservationSchema,
  type RecoveryRestoreGrant,
  RecoveryRestoreGrantSchema,
  type RecoveryUploadGrant,
  RecoveryUploadGrantSchema,
  type SessionTargetGrant,
  SessionTargetGrantSchema,
  type WorkloadAcceptance,
  type WorkloadExecutionReference,
  WorkloadExecutionReferenceSchema,
} from "@pstdio/pocketcoder-contracts";
import { z } from "zod";
import type { ProducerJournal } from "./journal";
import { type PublicationSelection, selectPublication } from "./publication";
import { SessionRunError } from "./run-error";
import { parseSessionRequest } from "./session-request";

export interface SessionRun {
  acceptance: WorkloadAcceptance;
  identity: ConversationRequestIdentity;
  inputDirectory?: string;
  priorMessages?: PriorMessage[];
  restorePriorMessages?: PriorMessage[];
  signal: AbortSignal;
  publicationPolicy?: NativePublicationPolicy;
  publishFile?: (selection: PublicationSelection) => ReturnType<typeof selectPublication>;
  // Held in memory only: these one-use capabilities never reach the journal.
  recovery?: RecoveryUploadGrant;
  restore?: RecoveryRestoreGrant;
  // The workspace on another controller this session's tools work in for this turn.
  target?: SessionTargetGrant;
  emit(key: string, role: ConversationMessageInput["role"], parts: ConversationPart[], fact?: ConversationFact): void;
}
export type RecoveryPointReceipt = { id: string; archiveDigest: string };
export type SessionRunner = (run: SessionRun) => Promise<"canceled" | void | { recoveryPoint: RecoveryPointReceipt }>;
type Snapshot = Exclude<ReturnType<typeof ProducerObservationSchema.parse>, { phase: "absent" }>;
interface Entry {
  snapshot: Snapshot;
  identity: ConversationRequestIdentity | null;
  keys: string[];
  notificationFailed?: boolean;
}

// This is the physical producer journal. The controller remains the request owner.
// Atomic snapshots make lookup and accept replay the same messages after a lost reply.
export class SessionProducer {
  private readonly entries = new Map<string, Entry>();
  private readonly active = new Map<string, { abort: AbortController; done: Promise<void> }>();
  private notifications = Promise.resolve();
  private accepting = true;

  constructor(
    private readonly journal: ProducerJournal,
    private readonly runner: SessionRunner,
    private readonly onMessage?: (message: ConversationMessageInput) => void | boolean | Promise<void | boolean>,
  ) {}

  async accept(raw: {
    acceptance: unknown;
    conversationIdentity: unknown;
    inputDirectory?: string;
    priorMessages?: PriorMessage[];
    restorePriorMessages?: PriorMessage[];
    requestInputIds?: string[];
    publicationPolicy?: unknown;
    recovery?: unknown;
    restore?: unknown;
    target?: unknown;
  }) {
    const { acceptance, identity, execution, requestInputs, message } = parseSessionRequest(raw);
    const key = this.key(execution);
    const existing = (await this.load(execution)) ?? this.entries.get(key);
    if (existing) {
      this.match(existing, acceptance.fingerprint);
      if (existing.identity && canonicalJson(existing.identity) !== canonicalJson(identity))
        throw new Error("Request identity conflict");
      return this.reply(existing);
    }
    if (!this.accepting) throw new Error("Session producer is quiescing");
    // One runner owns a conversation at a time. Different conversations may run independently.
    for (const activeKey of this.active.keys())
      if (this.entries.get(activeKey)?.identity?.conversation_id === identity.conversation_id)
        throw new Error("Conversation already has an active request");
    const entry: Entry = {
      identity,
      keys: [],
      snapshot: { execution, fingerprint: acceptance.fingerprint, phase: "accepted", outcome: null, messages: [] },
    };
    const abort = new AbortController();
    const policy =
      raw.publicationPolicy === undefined ? undefined : NativePublicationPolicySchema.parse(raw.publicationPolicy);
    const publication = policy ? { complete: false, objects: [] } : undefined;
    entry.snapshot.publication = publication;
    const run: SessionRun = {
      acceptance,
      identity,
      inputDirectory: raw.inputDirectory,
      priorMessages: raw.priorMessages ? z.array(PriorMessageSchema).parse(raw.priorMessages) : undefined,
      restorePriorMessages: raw.restorePriorMessages
        ? z.array(PriorMessageSchema).parse(raw.restorePriorMessages)
        : undefined,
      signal: abort.signal,
      publicationPolicy: policy,
      ...(raw.recovery ? { recovery: RecoveryUploadGrantSchema.parse(raw.recovery) } : {}),
      ...(raw.restore ? { restore: RecoveryRestoreGrantSchema.parse(raw.restore) } : {}),
      ...(raw.target ? { target: SessionTargetGrantSchema.parse(raw.target) } : {}),
      ...(policy && publication
        ? {
            publishFile: (selection: PublicationSelection) => {
              abort.signal.throwIfAborted();
              if (entry.snapshot.phase !== "running") throw new Error("Publication request is no longer running");
              const receipt = selectPublication(selection, policy, publication);
              this.save(entry);
              return receipt;
            },
          }
        : {}),
      emit: (id, role, parts, fact) => this.emit(entry, id, role, parts, fact),
    };
    this.emit(entry, "user", "user", [
      { type: "text", text: message },
      ...requestInputs
        .flatMap((id) => acceptance.inputs.objects.filter((file) => file.fileId === id))
        .map((file) => ({
          type: "file" as const,
          file_id: file.fileId,
          name: file.name,
          media_type: file.mediaType,
          size_bytes: file.sizeBytes,
        })),
    ]);
    this.entries.set(key, entry);
    const done = Promise.resolve().then(async () => {
      entry.snapshot.phase = "running";
      this.save(entry);
      try {
        const result = await this.runner(run);
        if (abort.signal.aborted || result === "canceled") this.finish(entry, "canceled");
        else this.finish(entry, "completed", result?.recoveryPoint);
      } catch (error) {
        if (!abort.signal.aborted)
          this.emit(entry, "error", "assistant", [
            {
              type: "error",
              code: "provider_error",
              message: (error instanceof Error ? error.message : String(error)).slice(0, 4096),
            },
          ]);
        if (abort.signal.aborted) this.finish(entry, "canceled");
        else this.finish(entry, "failed", undefined, error instanceof SessionRunError ? error.reasonCode : undefined);
      } finally {
        this.active.delete(key);
      }
    });
    this.active.set(key, { abort, done });
    return this.reply(entry);
  }

  async lookup(execution: WorkloadExecutionReference) {
    const entry = await this.load(execution);
    if (!entry) return { execution, phase: "absent" as const };
    return this.reply(entry);
  }

  async cancel(execution: WorkloadExecutionReference, fingerprint: string) {
    const key = this.key(execution);
    let entry = (await this.load(execution)) ?? this.entries.get(key);
    if (!entry) {
      entry = {
        identity: null,
        keys: [],
        snapshot: {
          execution,
          fingerprint,
          phase: "canceled",
          outcome: { status: "canceled", finalResponse: null },
          messages: [],
        },
      };
      this.entries.set(key, entry);
      this.save(entry);
    }
    this.match(entry, fingerprint);
    const active = this.active.get(key);
    active?.abort.abort();
    await active?.done;
    return this.reply(entry);
  }

  async ack(execution: WorkloadExecutionReference, fingerprint: string) {
    const entry = await this.require(execution, fingerprint);
    if (!["terminal", "canceled"].includes(entry.snapshot.phase)) throw new Error("Execution is still running");
    return this.reply(entry);
  }

  async quiesce() {
    this.accepting = false;
    await Promise.all([...this.active.values()].map(({ done }) => done));
    await this.notifications.catch(() => {});
  }

  async shutdown() {
    this.accepting = false;
    for (const { abort } of this.active.values()) abort.abort();
    await this.quiesce();
  }

  private key(execution: WorkloadExecutionReference) {
    return canonicalJson(WorkloadExecutionReferenceSchema.parse(execution));
  }
  private name(execution: WorkloadExecutionReference) {
    return digestOf(execution).slice(7);
  }
  // A reply waits until the journal holds everything it reports.
  private async reply(entry: Entry) {
    const snapshot = structuredClone(entry.snapshot);
    await this.journal.settled();
    return snapshot;
  }
  private save(entry: Entry) {
    this.journal.write(this.name(entry.snapshot.execution), JSON.stringify(entry));
  }
  private async load(execution: WorkloadExecutionReference) {
    const key = this.key(execution);
    const raw = this.entries.has(key) ? undefined : await this.journal.read(this.name(execution));
    // Another call may have loaded or created the entry while this one read the journal.
    const cached = this.entries.get(key);
    if (cached) return cached;
    if (raw === undefined) return;
    const saved = JSON.parse(raw) as Entry;
    const snapshot = ProducerObservationSchema.parse(saved.snapshot);
    if (snapshot.phase === "absent") throw new Error("Invalid journal entry");
    const entry: Entry = {
      snapshot,
      identity: saved.identity ? ConversationRequestIdentitySchema.parse(saved.identity) : null,
      keys: saved.keys,
      // After a restart, the lookup reply must carry any synthesized terminal along with its full transcript.
      notificationFailed: true,
    };
    this.entries.set(key, entry);
    // Never rerun an accepted ID when the previous process died without a terminal fact.
    if (!["terminal", "canceled"].includes(snapshot.phase)) this.finish(entry, "lost");
    return entry;
  }
  private match(entry: Entry, fingerprint: string) {
    if (entry.snapshot.fingerprint !== fingerprint) throw new Error("Request fingerprint conflict");
  }
  private async require(execution: WorkloadExecutionReference, fingerprint: string) {
    const entry = await this.load(execution);
    if (!entry) throw new Error("Execution not found");
    this.match(entry, fingerprint);
    return entry;
  }
  private emit(
    entry: Entry,
    key: string,
    role: ConversationMessageInput["role"],
    parts: ConversationPart[],
    fact?: ConversationFact,
  ) {
    if (!entry.identity) throw new Error("Message has no accepted identity");
    let sequence = entry.keys.indexOf(key);
    const added = sequence < 0;
    if (added) sequence = entry.keys.length;
    entry.snapshot.messages ??= [];
    const messages = entry.snapshot.messages;
    const previous = messages[sequence];
    const messageId = previous?.message_id ?? crypto.randomUUID();
    const message = ConversationMessageInputSchema.parse({
      message_id: messageId,
      role,
      parts,
      content: parts
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join(""),
      occurred_at: previous?.occurred_at ?? new Date().toISOString(),
      metadata: {},
      identity: {
        ...entry.identity,
        event_id: previous?.identity?.event_id ?? crypto.randomUUID(),
        message_id: messageId,
        sequence,
        revision: (previous?.identity?.revision ?? 0) + 1,
        ...(fact ? { fact } : {}),
      },
    });
    const candidate = [...messages];
    candidate[sequence] = message;
    const transcriptBytes = entry.snapshot.publication ? NATIVE_PUBLICATION_TRANSCRIPT_BYTES : 4 * 1024 * 1024;
    if (
      key !== "error" &&
      key !== "terminal" &&
      (candidate.length > 1000 || finalizedBytes(candidate) > transcriptBytes - 32 * 1024)
    )
      throw new Error("Session output limit exceeded");
    if (added) entry.keys.push(key);
    messages[sequence] = message;
    this.save(entry);
    // The control channel can commit a terminal fact as soon as it sees it.
    // Publish in order once the producer can replay the same facts after a restart.
    if (this.onMessage) {
      this.notifications = this.notifications
        .then(async () => {
          // A terminal notification would commit an incomplete transcript after a delivery failure.
          if (entry.notificationFailed) return;
          await this.journal.settled();
          if ((await this.onMessage?.(message)) === false) entry.notificationFailed = true;
        })
        .catch(() => {
          entry.notificationFailed = true;
        });
    }
  }
  private finish(
    entry: Entry,
    status: "completed" | "failed" | "canceled" | "lost",
    recoveryPoint?: RecoveryPointReceipt,
    reasonCode?: string,
  ) {
    for (const [index, message] of (entry.snapshot.messages ?? []).entries()) {
      if (!message.parts?.some((part) => part.type === "tool" && ["running", "pending"].includes(part.status)))
        continue;
      const parts = message.parts.map((part) =>
        part.type === "tool" && ["running", "pending"].includes(part.status)
          ? {
              ...part,
              status: status === "canceled" ? ("canceled" as const) : ("failed" as const),
              ended_at: new Date().toISOString(),
            }
          : part,
      );
      this.emit(entry, entry.keys[index]!, message.role, parts, message.identity?.fact);
    }
    const response = entry.snapshot.messages?.findLast((message) => message.identity?.fact?.type === "final_response");
    entry.snapshot.phase = status === "canceled" ? "canceled" : "terminal";
    entry.snapshot.outcome = {
      status,
      finalResponse: response?.content ?? null,
      ...(recoveryPoint ? { recoveryPoint } : {}),
      ...(reasonCode ? { reasonCode } : {}),
    };
    if (entry.snapshot.publication) entry.snapshot.publication.complete = status === "completed";
    this.emit(entry, "terminal", "system", [], { type: "turn_terminal", outcome: status });
  }
}

function finalizedBytes(messages: ConversationMessageInput[]) {
  return Buffer.byteLength(
    JSON.stringify(
      messages.map((message) => ({
        ...message,
        identity: message.identity
          ? { ...message.identity, revision: message.identity.revision + 1 }
          : message.identity,
        parts: message.parts?.map((part) =>
          part.type === "tool" && ["running", "pending"].includes(part.status)
            ? { ...part, status: "completed", ended_at: part.ended_at ?? "2000-01-01T00:00:00.000Z" }
            : part,
        ),
      })),
    ),
  );
}
