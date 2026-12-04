import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { managed } from "@pstdio/pocketcoder-contracts";
import { openProbeStore, type ProbeEnv, publicServer, readState } from "./release-fixture.test";
import { sessionRuntime } from "./release-runtime.test";
import { purgeWorkspace } from "./release-seed.test";

// What a client sent after cutover. A client saves each request before it sends it, so it can
// resend the same body after a lost reply or a rollback.
export interface CutoverAccount {
  requests: { sessionId: string; body: managed.RequestInput; acknowledged: boolean }[];
  purges: { workspaceId: string; idempotencyKey: string }[];
}

const accountPath = (root: string) => join(root, "account.json");

// New writes on the candidate: one acknowledged turn, one turn whose reply is lost, and a purge.
export async function cutover(env: ProbeEnv) {
  const state = await readState(env.root);
  const store = await openProbeStore(env);
  const api = await publicServer(store, env.root);
  let runtime: Awaited<ReturnType<typeof sessionRuntime>> | undefined;
  try {
    runtime = await sessionRuntime(
      store,
      env.root,
      { principalId: state.principalId, templateId: state.templateId, port: state.producerPort },
      "candidate",
    );
    const { f } = runtime;
    const sessionId = state.sessions.bound;
    // The seed's compute stopped with the old controller. Recovery fences it before the session
    // moves, so record that here, then bind the session to the candidate's live workspace.
    const at = new Date();
    await store.transition(state.workspaces.active, { from: ["ready"], to: "terminating", at });
    await store.transition(state.workspaces.active, { from: ["terminating"], to: "canceled", at });
    await store.managed.capacity.cleanup(state.workspaces.active, 0, "provider_fenced", at);
    const binding = await store.managed.sessions.binding(state.keys.owner.id, sessionId);
    if (!binding) throw new Error("The bound session lost its binding");
    await store.managed.sessions.bind({ principalId: state.principalId, sessionId }, binding.bindingRevision, {
      workspaceId: f.id,
      incarnationId: f.runtime.incarnationId,
      generation: binding.generation + 1,
    });
    const client = api.client(state.keys.owner.token);
    const account: CutoverAccount = { requests: [], purges: [] };
    const turn = { requestId: randomUUID(), message: "complete after the upgrade", attachments: [] };
    const lost = { requestId: randomUUID(), message: "complete with a lost reply", attachments: [] };
    account.requests.push(
      { sessionId, body: turn, acknowledged: true },
      { sessionId, body: lost, acknowledged: false },
    );
    account.purges.push({ workspaceId: state.workspaces.stopped, idempotencyKey: "purge-after-upgrade" });
    await writeFile(accountPath(env.root), JSON.stringify(account, null, 2));

    const accepted = await client.requests.submit(sessionId, turn);
    // The controller commits this request, but its reply never reaches the client.
    await client.requests.submit(sessionId, lost);
    for (const requestId of [turn.requestId, lost.requestId])
      await runtime.settle(
        async () => (await client.requests.get(sessionId, requestId)).state === "terminal",
        `candidate turn ${requestId}`,
      );
    const operationId = await purgeWorkspace(
      api,
      store,
      state.keys.owner.token,
      state.workspaces.stopped,
      "purge-after-upgrade",
    );
    return { turn: { requestId: turn.requestId, turnId: accepted.turnId }, lost: lost.requestId, operationId };
  } finally {
    await runtime?.close();
    await api.close();
    await store.close();
  }
}

// Resends every request and purge of the account with its original identity.
export async function replay(env: ProbeEnv) {
  const state = await readState(env.root);
  const account = JSON.parse(await readFile(accountPath(env.root), "utf8")) as CutoverAccount;
  const store = await openProbeStore(env);
  const api = await publicServer(store, env.root);
  try {
    const requests = [];
    for (const { sessionId, body } of account.requests) {
      const response = await api.request(state.keys.owner.token, `/v1/sessions/${sessionId}/requests`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      const request = (await response.json()) as managed.Request;
      requests.push({
        requestId: body.requestId,
        status: response.status,
        turnId: request.turnId,
        state: request.state,
      });
    }
    const purges = [];
    for (const { workspaceId, idempotencyKey } of account.purges) {
      const response = await api.request(state.keys.owner.token, `/v1/workspaces/${workspaceId}/purge`, {
        method: "POST",
        headers: { "idempotency-key": idempotencyKey },
        body: "{}",
      });
      const body = (await response.json()) as { state?: string; error?: { code: string } };
      purges.push({ workspaceId, status: response.status, state: body.state ?? body.error?.code ?? null });
    }
    return { requests, purges };
  } finally {
    await api.close();
    await store.close();
  }
}
