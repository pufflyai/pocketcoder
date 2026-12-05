// A consumer app built only on the published SDK. Live checks install the packed SDK into an empty
// folder and run this file there, once per provider. It reads from the template catalog which
// operations the provider lacks, checks that those are refused, and that the rest of the managed
// contract works the same. `start` runs the scenarios; `reconnect` continues a session from a new process.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { type managed, PocketCoderClient, PocketCoderError } from "@pstdio/pocketcoder-sdk";

export interface ClientCheck {
  url: string;
  keyFile: string;
  otherKeyFile: string;
  template: string;
  provider: string;
  // The deterministic model answers these prompts.
  prompts: { write: string; marker: string; recall: string; recalled: string; hold: string };
  session?: string;
}

const check = JSON.parse(process.env.POCKETCODER_CHECK ?? "{}") as ClientCheck;
const client = (keyFile: string) =>
  new PocketCoderClient({ baseUrl: check.url, apiKey: readFileSync(keyFile, "utf8").trim() });
const api = client(check.keyFile);
const NO_CONTEXT = "No earlier context.";

async function waitFor<T>(probe: () => Promise<T | undefined>, label: string, ms = 300_000) {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await new Promise((r) => setTimeout(r, 250))) {
    const value = await probe();
    if (value) return value;
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const settled = (sessionId: string, requestId: string, label: string) =>
  waitFor(async () => {
    const current = await api.requests.get(sessionId, requestId);
    return current.state === "terminal" && current.collection.state === "settled" ? current : undefined;
  }, label);

const ask = (sessionId: string, message: string, requestId = randomUUID()) =>
  api.requests.submit(sessionId, { requestId, message, attachments: [] });

async function completed(sessionId: string, message: string, label: string) {
  const done = await settled(sessionId, (await ask(sessionId, message)).requestId, label);
  assert.equal(done.outcome, "completed", `${label}: ${JSON.stringify(done)}`);
  return done;
}

async function outcome(call: () => Promise<unknown>) {
  try {
    await call();
    return { status: 200 };
  } catch (error) {
    if (!(error instanceof PocketCoderError)) throw error;
    return { status: error.status, code: error.code, message: error.message, details: error.details };
  }
}

// A turn that writes a file and reads it back, then a replay of the same request as a client that
// lost the reply. The replay returns the original turn instead of running it again.
async function writeTurn(sessionId: string) {
  const requestId = randomUUID();
  const accepted = await ask(sessionId, check.prompts.write, requestId);
  const done = await settled(sessionId, requestId, "write turn");
  assert.equal(done.outcome, "completed", JSON.stringify(done));
  assert.ok(done.finalResponse?.includes(check.prompts.marker), `the read returned ${done.finalResponse}`);
  const records = JSON.stringify((await api.sessions.snapshot(sessionId)).records);
  for (const tool of ["write", "read"]) assert.ok(records.includes(`"${tool}"`), `history shows the ${tool} tool`);
  const replay = await ask(sessionId, check.prompts.write, requestId);
  assert.equal(replay.turnId, accepted.turnId, "a replayed request returns the original turn");
  assert.equal(replay.finalResponse, done.finalResponse);
  const feed = await api.sessions.conversation(sessionId);
  assert.equal(feed.requests.filter((request) => request.requestId === requestId).length, 1);
  return { requestId, turnId: accepted.turnId, finalResponse: done.finalResponse };
}

// Operations the catalog lists as unsupported are refused with one error; supported ones work.
async function capabilities(sessionId: string, lacking: string[]) {
  const file = { inputId: randomUUID(), name: "brief.txt", mediaType: "text/plain", bytes: Buffer.from("brief") };
  const results = {
    attachments: await outcome(() => api.sessions.upload(sessionId, file)),
    ...(lacking.includes("previews")
      ? { previews: await outcome(() => api.sessions.openPreview(sessionId, "web")) }
      : {}),
  };
  for (const [operation, result] of Object.entries(results)) {
    if (!lacking.includes(operation)) {
      assert.equal(result.status, 200, `${operation} works: ${JSON.stringify(result)}`);
      continue;
    }
    assert.equal(result.status, 409, JSON.stringify(result));
    assert.equal(result.code, "operation.unsupported");
    assert.deepEqual(result.details, { provider: check.provider, operation });
  }
  return results;
}

// Another tenant's key sees none of this tenant's sessions or requests.
async function crossTenant(sessionId: string, requestId: string) {
  const other = client(check.otherKeyFile);
  const denied = {
    get: await outcome(() => other.sessions.get(sessionId)),
    conversation: await outcome(() => other.sessions.conversation(sessionId)),
    history: await outcome(() => other.sessions.history(sessionId)),
    request: await outcome(() => other.requests.get(sessionId, requestId)),
    submit: await outcome(() =>
      other.requests.submit(sessionId, { requestId: randomUUID(), message: "hi", attachments: [] }),
    ),
    cancel: await outcome(() => other.requests.cancel(sessionId, requestId)),
    close: await outcome(() => other.sessions.close(sessionId)),
  };
  for (const [call, result] of Object.entries(denied)) assert.equal(result.status, 404, `other tenant ${call}`);
  assert.ok(!JSON.stringify(await other.sessions.list()).includes(sessionId), "other tenant lists the session");
  return Object.fromEntries(Object.entries(denied).map(([call, result]) => [call, result.status]));
}

// B's running turn is canceled. A's turn, queued meanwhile, still completes with its own history,
// and B keeps working afterwards.
async function cancelOne(a: string, b: string) {
  const held = await ask(b, check.prompts.hold);
  await waitFor(async () => (await api.requests.get(b, held.requestId)).state === "running", "running turn");
  const waiting = await ask(a, check.prompts.recall);
  await api.requests.cancel(b, held.requestId);
  const canceled = await settled(b, held.requestId, "canceled turn");
  assert.equal(canceled.outcome, "canceled", JSON.stringify(canceled));
  const kept = await settled(a, waiting.requestId, "other chat's turn");
  assert.equal(kept.outcome, "completed", JSON.stringify(kept));
  assert.equal(kept.finalResponse, check.prompts.recalled);
  const after = await completed(b, check.prompts.recall, "turn after cancel");
  assert.equal(after.finalResponse, NO_CONTEXT);
  return { canceled: canceled.outcome, otherChat: kept.finalResponse, afterCancel: after.finalResponse };
}

async function start() {
  const item = (await api.templates.list()).find((template) => template.name === check.template);
  assert.equal(item?.provider.kind, check.provider, JSON.stringify(item));
  const lacking: string[] = item.provider.unsupportedOperations;
  const create = { sessionId: randomUUID(), profile: "chat", owner: "alice", group: "team-1" };
  const a = await api.sessions.create(create);
  assert.deepEqual(await api.sessions.create(create), a, "a replayed create returns the same session");
  const write = await writeTurn(a.sessionId);
  const b = await api.sessions.create({ ...create, sessionId: randomUUID() });
  assert.equal((await completed(b.sessionId, check.prompts.recall, "sibling turn")).finalResponse, NO_CONTEXT);
  // The sibling joins A's workspace instead of draining it, so A stays placed.
  assert.equal((await api.sessions.get(a.sessionId)).state, "ready", "a sibling leaves the first session placed");
  const refused = await capabilities(b.sessionId, lacking);
  const denied = await crossTenant(a.sessionId, write.requestId);
  const cancel = await cancelOne(a.sessionId, b.sessionId);
  return { provider: item.provider, sessions: { a: a.sessionId, b: b.sessionId }, write, refused, denied, cancel };
}

async function reconnect(sessionId: string) {
  const session = await api.sessions.get(sessionId);
  const feed = await api.sessions.conversation(sessionId);
  assert.ok(feed.requests.some((request: managed.Request) => request.outcome === "completed"));
  const recalled = await completed(sessionId, check.prompts.recall, "turn after reconnect");
  assert.equal(recalled.finalResponse, check.prompts.recalled);
  return { sessionId, state: session.state, requests: feed.requests.length, recalled: recalled.finalResponse };
}

const result = process.argv[2] === "reconnect" ? await reconnect(check.session ?? "") : await start();
// Proves the SDK came from the installed package, not a workspace checkout.
console.log(JSON.stringify({ sdk: import.meta.resolve("@pstdio/pocketcoder-sdk"), ...result }));
