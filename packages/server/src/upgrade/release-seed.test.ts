import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { snapshotOf } from "@pstdio/pocketcoder-contracts";
import type { Store } from "@pstdio/pocketcoder-runtime-core";
import {
  insertKey,
  openProbeStore,
  PROFILE,
  type ProbeEnv,
  type ProbeState,
  publicServer,
  waitFor,
  writeState,
} from "./release-fixture.test";
import { persistentTemplate, sessionRuntime } from "./release-runtime.test";

type Api = Awaited<ReturnType<typeof publicServer>>;

export const BRIEF = "brief written before the upgrade\n";

async function expectStatus(response: Response, status: number, what: string) {
  if (response.status !== status) throw new Error(`${what}: ${response.status} ${await response.text()}`);
  return response.json() as Promise<Record<string, unknown> & { id: string }>;
}

// A workspace that ran and wrote files, outputs and logs. `preserve` stops it with a checkpoint;
// otherwise it fails and keeps its files for recovery.
async function stoppedWorkspace(api: Api, store: Store, token: string, name: string, preserve = false) {
  const created = await api.request(token, "/v1/workspaces", {
    method: "POST",
    headers: { "idempotency-key": name },
    body: JSON.stringify({ external_id: name, template: { name: "fixture-persistent" } }),
  });
  const { id } = await expectStatus(created, 201, `create ${name}`);
  await api.server.scheduler.tick();
  await waitFor(async () => (await store.getWorkspaceStorage(id))?.state === "ready", `${name} storage`);
  const storage = await store.getWorkspaceStorage(id);
  if (!storage) throw new Error(`${name} storage is missing`);
  await writeFile(join(String(storage.providerRef.root), "worktree", "marker.txt"), `retained by ${name}`);
  const at = new Date();
  await store.appendOutput({ workspaceId: id, seq: 0, name: "result", value: `output of ${name}`, occurredAt: at });
  await store.appendLogs(id, [
    { stream: "stdout", occurredAt: at, content: new TextEncoder().encode(`log of ${name}`) },
  ]);
  if (!preserve) {
    const row = await store.getWorkspace(id);
    if (!row) throw new Error(`${name} is missing`);
    await api.server.scheduler.fail(row, "child_exit_failure", at);
    await waitFor(async () => (await store.getWorkspace(id))?.state === "failed", `${name} failure`);
    return { id, checkpointId: null };
  }
  // The fake driver has no agent; mark the runtime ready as its registration would.
  await store.transition(id, { from: ["provisioning"], to: "connected", at });
  await store.transition(id, { from: ["connected"], to: "ready", at, patch: { readyAt: at, lastActivityAt: at } });
  const preserved = await api.request(token, `/v1/workspaces/${id}/preserve`, {
    method: "POST",
    headers: { "idempotency-key": `preserve-${name}` },
    body: JSON.stringify({ label: "before-upgrade" }),
  });
  const body = (await expectStatus(preserved, 202, "preserve")) as unknown as {
    checkpoint: { id: string };
    operation: { id: string };
  };
  await waitFor(async () => (await store.getOperation(body.operation.id))?.state === "succeeded", "checkpoint");
  return { id, checkpointId: body.checkpoint.id };
}

export async function purgeWorkspace(api: Api, store: Store, token: string, id: string, key: string) {
  const response = await api.request(token, `/v1/workspaces/${id}/purge`, {
    method: "POST",
    headers: { "idempotency-key": key },
    body: "{}",
  });
  const operation = await expectStatus(response, 202, `purge ${id}`);
  await waitFor(async () => (await store.getOperation(operation.id))?.state === "succeeded", `purge ${id}`);
  return operation.id;
}

// Writes every kind of record the release supports, using its own store writers for setup and
// its public API for everything a client or operator would do.
export async function seed(env: ProbeEnv) {
  const store = await openProbeStore(env);
  const api = await publicServer(store, env.root);
  let runtime: Awaited<ReturnType<typeof sessionRuntime>> | undefined;
  try {
    const principal = await store.createPrincipal("upgrade-owner", ["admin"], ["*"]);
    const keys = {
      owner: await insertKey(store, principal.id, []),
      reader: await insertKey(store, principal.id, ["sessions:read"]),
      revoked: await insertKey(store, principal.id, []),
    };
    await expectStatus(
      await api.request(keys.owner.token, `/v1/principals/${principal.id}/keys/${keys.revoked.id}`, {
        method: "DELETE",
      }),
      200,
      "revoke key",
    );
    const { row: template } = await store.upsertTemplate({ ...snapshotOf(persistentTemplate()), description: null });
    const { id: stopped, checkpointId } = await stoppedWorkspace(api, store, keys.owner.token, "stopped", true);
    const { id: purged } = await stoppedWorkspace(api, store, keys.owner.token, "purged");
    await purgeWorkspace(api, store, keys.owner.token, purged, "purge-before-upgrade");

    runtime = await sessionRuntime(
      store,
      env.root,
      { principalId: principal.id, templateId: template.id, port: 0 },
      "seed",
    );
    const { f } = runtime;
    await store.publishTemplate(keys.owner.id, f.runtime.template.manifest);
    await store.managed.profiles.reconcile(
      principal.id,
      {
        [PROFILE]: {
          template: f.runtime.template.name,
          templateVersion: f.runtime.template.version,
          placement: "shared",
          limits: { workspacesPerOwner: 5, sessionsPerWorkspace: 8 },
          dispatchDeadlineSeconds: 600,
        },
      },
      {},
    );
    const client = api.client(keys.owner.token);
    const session = async () =>
      (await client.sessions.create({ sessionId: randomUUID(), profile: PROFILE, owner: "upgrade-owner" })).sessionId;
    const bound = await session();
    await store.managed.sessions.bind({ principalId: principal.id, sessionId: bound }, 0, {
      workspaceId: f.id,
      incarnationId: f.runtime.incarnationId,
      generation: 1,
    });
    const terminal = (requestId: string) => async () =>
      (await client.requests.get(bound, requestId)).state === "terminal";
    const turn = async (message: string) => {
      const request = await client.requests.submit(bound, { requestId: randomUUID(), message, attachments: [] });
      await runtime?.settle(terminal(request.requestId), message);
      return request.requestId;
    };
    const completed = await turn("complete before the upgrade");
    const published = await turn("publish the report");
    const stoppedRequest = await client.requests.submit(bound, {
      requestId: randomUUID(),
      message: "wait until stopped",
      attachments: [],
    });
    await runtime.settle(
      async () => (await client.requests.get(bound, stoppedRequest.requestId)).state === "running",
      "running turn",
    );
    await client.requests.cancel(bound, stoppedRequest.requestId);
    await runtime.settle(terminal(stoppedRequest.requestId), "stopped turn");

    // A session without compute keeps its accepted request and attachment until it is placed.
    const unbound = await session();
    const brief = await client.files.put(unbound, {
      inputId: randomUUID(),
      name: "brief.txt",
      mediaType: "text/plain",
      bytes: new TextEncoder().encode(BRIEF),
    });
    const pending = await client.requests.submit(unbound, {
      requestId: randomUUID(),
      message: "use the brief",
      attachments: [brief.reference.inputId],
    });
    const state: ProbeState = {
      principalId: principal.id,
      templateId: template.id,
      producerPort: runtime.port,
      keys,
      workspaces: { active: f.id, stopped, purged },
      checkpointId: checkpointId as string,
      outputName: "result",
      sessions: { bound, unbound },
      requests: { completed, published, stopped: stoppedRequest.requestId, pending: pending.requestId },
      inputId: brief.reference.inputId,
    };
    await writeState(env.root, state);
    return { principalId: principal.id, workspaces: state.workspaces, sessions: state.sessions };
  } finally {
    await runtime?.close();
    await api.close();
    await store.close();
  }
}
