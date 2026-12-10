import {
  ApiError,
  canonicalJson,
  type ExecutionRecord,
  executionAcceptEnvelope,
  executionAckEnvelope,
  executionCancelEnvelope,
  executionLookupEnvelope,
  executionPublicationPolicy,
  executionSettled,
  ProducerObservationSchema,
} from "@pstdio/pocketcoder-contracts";
import {
  ExecutionRefusedError,
  type ExecutionTransport,
  type ReadStorageCapacity,
  type Store,
  type WorkspaceDriver,
  type WorkspaceRow,
} from "@pstdio/pocketcoder-runtime-core";
import type { SessionTargets } from "../attach/session-targets";
import type { InputStorage } from "../attachments/input-storage";
import type { RivetInputs } from "../attachments/rivet-inputs";
import { prepareExecutionInputs } from "../control-channel/execution-inputs";
import type { Hub } from "../control-channel/hub";
import type { RecoveryArchives } from "../sessions/recovery-archives";
import { finalizeServiceExecution } from "./execution-finalization";
import type { LiveTurns } from "./live-turns";

function refusalMessage(status: number, body: string | undefined) {
  const text = Buffer.from(body ?? "", "base64")
    .toString()
    .trim()
    .slice(0, 500);
  return text || `Producer refused the execution with HTTP ${status}.`;
}

function executionEndpoint(record: ExecutionRecord, workspace: WorkspaceRow, action: string) {
  const spec = workspace.runtimeRegistration?.template?.manifest.spec;
  const operation = spec?.operations[record.acceptance.operation];
  const adapter = operation && spec?.adapters[operation.adapter];
  const service = adapter?.service;
  if (adapter?.protocol !== "pocketcoder.execution/v1" || !service)
    throw new ApiError("operation.conflict", "No installed execution service protocol.");
  const path = `/executions/${action}`;
  const route = spec?.services[service]?.routes.find(
    (r) => r.method === "POST" && r.path === path && r.responseMode === "buffered",
  );
  if (!route) throw new ApiError("relay.route_not_allowed", "Execution endpoint is not declared.");
  return { service, path, route };
}

async function acceptEnvelope(
  deps: {
    store: Store;
    recovery?: RecoveryArchives;
    rivetInputs?: RivetInputs;
    sessionSeedBytes?: number;
    targets?: Pick<SessionTargets, "grant">;
  },
  record: ExecutionRecord,
  workspace: WorkspaceRow,
  inputDirectory: string | undefined,
) {
  const grants = (await deps.recovery?.grants(record, workspace)) ?? {};
  const target = await deps.targets?.grant(record, workspace);
  const inputGrant =
    deps.rivetInputs && workspace.providerKind === "rivet" && record.acceptance.inputs.objects.length
      ? deps.rivetInputs.grant(record.acceptance, workspace)
      : undefined;
  const envelope = {
    ...executionAcceptEnvelope(
      record.acceptance,
      record.conversationIdentity,
      inputDirectory,
      executionPublicationPolicy(workspace.runtimeRegistration?.template?.manifest.spec, record.acceptance.operation),
      record.requestInputIds,
    ),
    ...(grants.recovery ? { recovery: grants.recovery } : {}),
    ...(grants.restore ? { restore: grants.restore } : {}),
    ...(target ? { target } : {}),
    ...(inputGrant ? { inputGrant } : {}),
  };
  const { route } = executionEndpoint(record, workspace, "accept");
  const historyFields = { priorMessages: [], ...(grants.restore ? { restorePriorMessages: [] } : {}) };
  // Reserve the fixed body and its capabilities before fitting either history into the route.
  const remaining = route.maxRequestBytes - Buffer.byteLength(JSON.stringify({ ...envelope, ...historyFields }));
  const maxBytes = Math.max(
    0,
    Math.min(deps.sessionSeedBytes ?? 1_048_576, Math.floor(remaining / (grants.restore ? 2 : 1))),
  );
  const seed = await deps.store.managed.requests.historySeed(record, workspace, maxBytes, grants.restoredTurnId);
  return {
    ...envelope,
    ...(seed?.messages.length ? { priorMessages: seed.messages } : {}),
    ...(seed?.restoreMessages?.length ? { restorePriorMessages: seed.restoreMessages } : {}),
  };
}

// Service adapters use fixed, template-declared endpoints and targeted cancellation.
export function conversationTransport(deps: {
  store: Store;
  hub: Hub;
  liveTurns: LiveTurns;
  inputs?: InputStorage;
  driver: Pick<WorkspaceDriver, "publishInputs" | "releaseInputProjection">;
  readCapacity?: ReadStorageCapacity;
  sessionSeedBytes?: number;
  recovery?: RecoveryArchives;
  rivetInputs?: RivetInputs;
  targets?: Pick<SessionTargets, "grant">;
}): ExecutionTransport {
  async function call(
    record: ExecutionRecord,
    workspace: WorkspaceRow,
    action: "accept" | "lookup" | "cancel" | "ack",
    body: unknown,
    control = false,
  ) {
    const { service, path, route } = executionEndpoint(record, workspace, action);
    const payload = JSON.stringify(body);
    if (Buffer.byteLength(payload) > route.maxRequestBytes) {
      if (action === "accept") throw new ExecutionRefusedError(413, "Execution envelope exceeds the route limit.");
      throw new ApiError("relay.body_too_large", "Execution envelope exceeds the route limit.");
    }
    const method = control ? "relayExecutionCancel" : "relay";
    const reply = await deps.hub[method](workspace.id, {
      service,
      method: "POST",
      path,
      query: {},
      headers: { "content-type": "application/json" },
      body_b64: Buffer.from(payload).toString("base64"),
      deadline_ms: Math.min(route.deadlineSeconds * 1000, Math.max(1, workspace.deadlineAt.getTime() - Date.now())),
    });
    // A client error answering accept is the producer refusing this execution; anything else may still be in flight.
    if (action === "accept" && !reply.error_code && reply.status && reply.status >= 400 && reply.status < 500)
      throw new ExecutionRefusedError(reply.status, refusalMessage(reply.status, reply.body_b64));
    if (reply.error_code || !reply.status || reply.status >= 300)
      throw new ApiError("relay.upstream_error", "Execution response is unsettled; reconcile the same producer ID.");
    const bytes = Buffer.from(reply.body_b64 ?? "", "base64");
    if (bytes.byteLength > route.maxResponseBytes)
      throw new ApiError("relay.body_too_large", "Execution response exceeds the route limit.");
    return bytes;
  }
  async function observe(record: ExecutionRecord, workspace: WorkspaceRow, bytes: Buffer, control = false) {
    const fact = ProducerObservationSchema.parse(JSON.parse(bytes.toString()));
    if (canonicalJson(fact.execution) !== canonicalJson(record.acceptance.execution))
      throw new ApiError("operation.conflict", "Producer observation target mismatch.");
    if (fact.phase === "absent") return "absent" as const;
    if (fact.fingerprint !== record.acceptance.fingerprint)
      throw new ApiError("operation.conflict", "Producer fingerprint conflict.");
    // Finish the canonical record before terminal execution observation can commit
    // request history or acknowledge the producer. Lookup replays the same revisions.
    for (const message of fact.messages ?? []) {
      const identity = message.identity;
      const request = record.conversationIdentity;
      if (
        !identity ||
        !request ||
        identity.conversation_id !== request.conversation_id ||
        identity.turn_id !== request.turn_id ||
        identity.request_id !== request.request_id ||
        identity.request_fingerprint !== request.request_fingerprint ||
        identity.authority !== request.authority
      )
        throw new ApiError("operation.conflict", "Producer message does not belong to this execution.");
      await deps.liveTurns.receive(workspace.id, { ...message, identity });
    }
    if (fact.publication) {
      const publications = fact.publication.objects.map((object) => {
        const bytes = Buffer.from(object.contentBase64, "base64");
        if (bytes.toString("base64") !== object.contentBase64)
          throw new ApiError("operation.conflict", "Publication encoding is invalid.");
        return { ...object, bytes };
      });
      await deps.store.exports.publish(
        fact.execution,
        fact.fingerprint,
        publications,
        fact.publication.complete,
        new Date(),
        await deps.readCapacity?.(),
      );
    }
    if (fact.phase === "accepted") return;
    const recorded = await deps.store.executions.observe(
      fact.execution,
      fact.fingerprint,
      fact.phase,
      workspace.connectionEpoch,
      new Date(),
      fact.outcome,
    );
    if (recorded && ["terminal", "canceled"].includes(fact.phase)) {
      await deps.store.exports.seal(fact.execution, new Date());
      await call(record, workspace, "ack", executionAckEnvelope(record.acceptance), control);
      await deps.store.executions.acknowledge(fact.execution, fact.fingerprint, new Date());
      await finalizeServiceExecution(deps, record, workspace);
    }
  }
  return {
    connected: (workspace) => deps.hub.isConnected(workspace.id),
    async accept(record, workspace) {
      const inputDirectory =
        workspace.providerKind === "rivet" && deps.rivetInputs
          ? undefined
          : await prepareExecutionInputs(deps, record, workspace);
      const latest = await deps.store.executions.claim(record.acceptance.execution, new Date());
      if (!latest || executionSettled(latest.record)) return;
      if (latest.record.cancel) {
        await this.cancel(latest.record, workspace);
        return;
      }
      if (!(await deps.store.executions.beforeSend(record.acceptance.execution, new Date()))) {
        const current = await deps.store.executions.get(record.acceptance.execution);
        if (current?.finalizationBasis === "never_sent") await finalizeServiceExecution(deps, current, workspace);
        return;
      }
      const envelope = await acceptEnvelope(deps, record, workspace, inputDirectory);
      const reply = await call(record, workspace, "accept", envelope);
      if ((await observe(record, workspace, reply)) === "absent")
        throw new ApiError("relay.upstream_error", "Producer did not accept the operation.");
    },
    async lookup(record, workspace) {
      return observe(
        record,
        workspace,
        await call(record, workspace, "lookup", executionLookupEnvelope(record.acceptance.execution)),
      );
    },
    release: (record, workspace) => finalizeServiceExecution(deps, record, workspace),
    async acknowledge(record, workspace) {
      await deps.store.exports.seal(record.acceptance.execution, new Date());
      await call(record, workspace, "ack", executionAckEnvelope(record.acceptance), Boolean(record.cancel));
      await deps.store.executions.acknowledge(record.acceptance.execution, record.acceptance.fingerprint, new Date());
      await finalizeServiceExecution(deps, record, workspace);
    },
    async cancel(record, workspace) {
      if (!record.cancel) throw new Error("Cancel intent missing");
      await observe(
        record,
        workspace,
        await call(
          record,
          workspace,
          "cancel",
          executionCancelEnvelope(record.acceptance, record.cancel.cancelId),
          true,
        ),
        true,
      );
    },
  };
}

export function executionTransport(process: ExecutionTransport, conversation: ExecutionTransport): ExecutionTransport {
  const owner = (record: ExecutionRecord) => (record.acceptance.execution.owner === "process" ? process : conversation);
  return {
    connected: (workspace) => process.connected(workspace) || conversation.connected(workspace),
    accept: (r, w) => owner(r).accept(r, w),
    lookup: (r, w) => owner(r).lookup(r, w),
    cancel: (r, w) => owner(r).cancel(r, w),
    acknowledge: (r, w) => owner(r).acknowledge(r, w),
    release: async (r, w) => owner(r).release?.(r, w),
  };
}
