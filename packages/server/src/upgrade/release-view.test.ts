import { createHash, randomUUID } from "node:crypto";
import type { managed } from "@pstdio/pocketcoder-contracts";
import { openProbeStore, type ProbeEnv, publicServer, readState } from "./release-fixture.test";

type Api = Awaited<ReturnType<typeof publicServer>>;

const sha256 = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

async function read(api: Api, token: string, path: string) {
  const response = await api.request(token, path);
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : null };
}

function items(body: Record<string, unknown> | null) {
  return ((body?.items ?? body?.templates ?? []) as Record<string, unknown>[]) ?? [];
}

// One logical turn per request: its outcome and how many user and final messages it shows.
function turns(conversation: managed.SessionConversation) {
  return conversation.requests.map((request) => {
    const messages = conversation.messages.filter((message) => message.requestId === request.requestId);
    return {
      requestId: request.requestId,
      turnId: request.turnId,
      state: request.state,
      outcome: request.outcome,
      finalResponse: request.finalResponse,
      userMessages: messages.filter((message) => message.role === "user").length,
      finalMessages: messages.filter((message) => message.final).length,
    };
  });
}

// Everything a client and an operator can see through public calls, without timestamps, so
// views from different releases and phases compare exactly.
export async function observe(env: ProbeEnv) {
  const state = await readState(env.root);
  const store = await openProbeStore(env);
  const api = await publicServer(store, env.root);
  try {
    const { owner, reader, revoked } = state.keys;
    const client = api.client(owner.token);
    const denied = await api.request(reader.token, `/v1/sessions/${state.sessions.bound}/requests`, {
      method: "POST",
      body: JSON.stringify({ requestId: randomUUID(), message: "a reader cannot write", attachments: [] }),
    });
    const keys = {
      owner: (await read(api, owner.token, "/v1/principals")).status,
      readerRead: (await read(api, reader.token, `/v1/sessions/${state.sessions.bound}`)).status,
      readerWrite: denied.status,
      revoked: (await read(api, revoked.token, "/v1/principals")).status,
    };
    const templates = items((await read(api, owner.token, "/v1/templates")).body)
      .map((template) => `${template.name}@${template.version}`)
      .sort();
    const workspaces: Record<string, unknown> = {};
    for (const [name, id] of Object.entries(state.workspaces)) {
      const workspace = await read(api, owner.token, `/v1/workspaces/${id}`);
      const outputs = await read(api, owner.token, `/v1/workspaces/${id}/outputs`);
      const logs = await read(api, owner.token, `/v1/workspaces/${id}/logs`);
      workspaces[name] = {
        id,
        status: workspace.status,
        state: workspace.body?.state ?? null,
        outputs:
          outputs.status === 200
            ? items(outputs.body).map((output) => `${output.name}=${output.value}`)
            : outputs.status,
        logs: logs.status === 200 ? items(logs.body).map((log) => `${log.stream}:${log.content}`) : logs.status,
      };
    }
    const checkpoint = await read(api, owner.token, `/v1/checkpoints/${state.checkpointId}`);
    const sessions: Record<string, ReturnType<typeof turns>> = {};
    for (const [name, id] of Object.entries(state.sessions))
      sessions[name] = turns(await client.sessions.conversation(id));
    const collection = await client.requests.collection(state.sessions.bound, state.requests.published);
    const exports = [];
    for (const object of collection.objects)
      exports.push({
        name: object.name,
        sha256: object.sha256,
        sizeBytes: object.sizeBytes,
        content: sha256(await client.files.content(state.sessions.bound, object.exportId)),
      });
    const input = await client.files.get(state.sessions.unbound, state.inputId);
    return {
      principalId: state.principalId,
      keys,
      templates,
      workspaces,
      checkpoint: {
        id: state.checkpointId,
        status: checkpoint.status,
        state: checkpoint.body?.state ?? null,
        label: checkpoint.body?.label ?? null,
      },
      sessions,
      exports,
      attachment: { state: input.state, sha256: input.reference.sha256, sizeBytes: input.reference.sizeBytes },
    };
  } finally {
    await api.close();
    await store.close();
  }
}

export type ReleaseView = Awaited<ReturnType<typeof observe>>;
