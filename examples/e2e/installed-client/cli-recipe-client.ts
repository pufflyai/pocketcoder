// A consumer app built only on the published SDK, for the Rivet CLI recipe check. Its chats run a
// consumer CLI that the template pins into the agent's shell. It reads its settings from
// POCKETCODER_CHECK and prints one JSON line. Commands:
//   start                 five chats with their own histories, the older revision, cancel, upload,
//                         history and another tenant
//   resume                every chat after a controller restart
//   create <profile>      a new chat for alice
//   ask <session> <text>  one turn, returning its final response
//   close|purge <session>
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { PocketCoderClient, PocketCoderError } from "@pstdio/pocketcoder-sdk";

export interface CliRecipeCheck {
  url: string;
  keyFile: string;
  otherKeyFile: string;
  template: string;
  gitRecipes?: boolean;
  // The deterministic model answers these prompts.
  prompts: { write: string; recall: string; hold: string; whoami: string; version: string };
  sessions?: { chats: string[]; old: string; markers: Record<string, string> };
}

const check = JSON.parse(process.env.POCKETCODER_CHECK ?? "{}") as CliRecipeCheck;
const client = (keyFile: string) =>
  new PocketCoderClient({ baseUrl: check.url, apiKey: readFileSync(keyFile, "utf8").trim() });
const api = client(check.keyFile);

async function waitFor<T>(probe: () => Promise<T | undefined>, label: string, ms = 300_000) {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await new Promise((r) => setTimeout(r, 250))) {
    const value = await probe();
    if (value) return value;
  }
  throw new Error(`Timed out waiting for ${label}`);
}

// Submit, then poll until the turn is settled.
async function turn(sdk: PocketCoderClient, sessionId: string, message: string) {
  const { requestId } = await sdk.requests.submit(sessionId, { requestId: randomUUID(), message, attachments: [] });
  return waitFor(async () => {
    const current = await sdk.requests.get(sessionId, requestId);
    return current.state === "terminal" && current.collection.state === "settled" ? current : undefined;
  }, `turn in ${sessionId}`);
}

async function answer(sessionId: string, message: string, sdk = api) {
  const done = await turn(sdk, sessionId, message);
  assert.equal(done.outcome, "completed", JSON.stringify(done));
  // The shell's output ends with a newline that the model may or may not keep.
  return (done.finalResponse ?? "").trim();
}

async function outcome(call: () => Promise<unknown>) {
  try {
    await call();
    return { status: 200 };
  } catch (error) {
    if (!(error instanceof PocketCoderError)) throw error;
    return { status: error.status, code: error.code, details: error.details };
  }
}

const cliOutput = (version: string, owner: string, sessionId: string) =>
  `Ran: stand-in ${version} owner=${owner} session=${sessionId}`;
const writePrompt = (marker: string) => check.prompts.write.replace("MARKER", marker);

// Both revisions are in one catalog, each with its own digest.
async function catalog() {
  const items = (await api.templates.list()).filter((item) => item.name === check.template);
  assert.deepEqual(items.map((item) => item.version).sort(), ["1.0.0", "2.0.0"]);
  for (const item of items) assert.equal(item.provider.kind, "rivet");
  return Object.fromEntries(items.map((item) => [item.version, item.digest]));
}

// Five chats of one owner run at the same time. Each writes its own marker, runs the CLI with its
// own token, and recalls only its own marker.
async function fiveChats() {
  const create = (profile: string) =>
    api.sessions.create({ sessionId: randomUUID(), profile, owner: "alice", group: "team-1" });
  const chats = await Promise.all([1, 2, 3, 4, 5].map(() => create("cli")));
  const markers = Object.fromEntries(chats.map((chat) => [chat.sessionId, `marker-${randomUUID()}`]));
  const written = await Promise.all(
    chats.map((chat) => answer(chat.sessionId, writePrompt(markers[chat.sessionId] ?? ""))),
  );
  for (const [index, chat] of chats.entries()) assert.equal(written[index], `Read back: ${markers[chat.sessionId]}`);
  const cli = await Promise.all(chats.map((chat) => answer(chat.sessionId, check.prompts.whoami)));
  for (const [index, chat] of chats.entries()) assert.equal(cli[index], cliOutput("2.0.0", "alice", chat.sessionId));
  const recalled = await Promise.all(chats.map((chat) => answer(chat.sessionId, check.prompts.recall)));
  for (const [index, chat] of chats.entries())
    assert.equal(recalled[index], `You asked me to write note.txt containing: ${markers[chat.sessionId]}`);
  // None was drained by its siblings, and renewed tokens never took a chat out of ready.
  for (const chat of chats) assert.equal((await api.sessions.get(chat.sessionId)).state, "ready");
  return { chats: chats.map((chat) => chat.sessionId), markers, cli: cli[0] };
}

// A chat on the profile pinned to the older revision keeps the older package.
async function olderRevision() {
  const old = await api.sessions.create({
    sessionId: randomUUID(),
    profile: "cli-v1",
    owner: "alice",
    group: "team-1",
  });
  const version = await answer(old.sessionId, check.prompts.version);
  assert.equal(version, "Ran: stand-in 1.0.0");
  assert.equal(await answer(old.sessionId, check.prompts.whoami), cliOutput("1.0.0", "alice", old.sessionId));
  return { session: old.sessionId, version };
}

// One chat's running turn is canceled while a sibling's turn completes. Then both keep working.
async function cancelOne(chat: string, sibling: string, markers: Record<string, string>) {
  const { requestId } = await api.requests.submit(chat, {
    requestId: randomUUID(),
    message: check.prompts.hold,
    attachments: [],
  });
  await waitFor(async () => (await api.requests.get(chat, requestId)).state === "running", "running turn");
  const meanwhile = turn(api, sibling, check.prompts.recall);
  await api.requests.cancel(chat, requestId);
  const canceled = await waitFor(async () => {
    const current = await api.requests.get(chat, requestId);
    return current.state === "terminal" ? current : undefined;
  }, "canceled turn");
  assert.equal(canceled.outcome, "canceled", JSON.stringify(canceled));
  assert.equal(
    (await meanwhile).finalResponse?.trim(),
    `You asked me to write note.txt containing: ${markers[sibling]}`,
  );
  assert.equal(await answer(chat, check.prompts.whoami), cliOutput("2.0.0", "alice", chat));
  return { canceled: canceled.outcome };
}

// The canonical history holds each chat's own turns, including the CLI's output.
async function history(chats: string[], markers: Record<string, string>) {
  const [first, second] = chats as [string, string];
  const records = JSON.stringify((await api.sessions.snapshot(first)).records);
  assert.ok(records.includes(markers[first] ?? "-"), "the chat's own marker is in its history");
  assert.ok(records.includes(`session=${first}`), "the CLI's output is in its history");
  assert.ok(!records.includes(markers[second] ?? "-"), "a sibling's marker is not in its history");
  const page = await api.sessions.history(first, { limit: 5 });
  return { records: (await api.sessions.snapshot(first)).records.length, firstPage: page.records.length };
}

// Another tenant sees nothing of this tenant's chats. Its own chat's CLI token names its own owner.
async function otherTenant(sessionId: string) {
  const other = client(check.otherKeyFile);
  const denied = {
    get: await outcome(() => other.sessions.get(sessionId)),
    history: await outcome(() => other.sessions.history(sessionId)),
    submit: await outcome(() =>
      other.requests.submit(sessionId, { requestId: randomUUID(), message: "hi", attachments: [] }),
    ),
    close: await outcome(() => other.sessions.close(sessionId)),
  };
  for (const [call, result] of Object.entries(denied)) assert.equal(result.status, 404, `other tenant ${call}`);
  const own = await other.sessions.create({ sessionId: randomUUID(), profile: "cli", owner: "bob", group: "team-2" });
  assert.equal(await answer(own.sessionId, check.prompts.whoami, other), cliOutput("2.0.0", "bob", own.sessionId));
  return {
    denied: Object.fromEntries(Object.entries(denied).map(([call, r]) => [call, r.status])),
    own: own.sessionId,
  };
}

async function recipeArtifacts(digests: Record<string, string>) {
  const { items } = await api.workspaces.list({ state: "ready" });
  const versions = [...new Set(items.map((item) => item.template.version))].sort();
  assert.deepEqual(versions, ["1.0.0", "2.0.0"]);
  for (const workspace of items) {
    const { template, provider_artifact } = workspace;
    assert.ok(template.recipe?.provider.kind === "rivet");
    assert.deepEqual(provider_artifact, template.recipe.provider.artifact);
    assert.equal(provider_artifact?.build, digests[template.version]);
  }
  return Object.fromEntries(items.map((item) => [item.template.version, item.provider_artifact?.build]));
}

async function pinnedRecipes() {
  const digests = await catalog();
  const current = await api.sessions.create({
    sessionId: randomUUID(),
    profile: "cli",
    owner: "alice",
    group: "team-1",
  });
  const version = await answer(current.sessionId, check.prompts.version);
  assert.equal(version, "Ran: stand-in 2.0.0");
  const old = await olderRevision();
  const artifacts = await recipeArtifacts(digests);
  await api.sessions.close(old.session);
  await api.sessions.close(current.sessionId);
  return { versions: [old.version, version], artifacts };
}

async function start() {
  const digests = await catalog();
  const five = await fiveChats();
  const old = await olderRevision();
  const artifacts = check.gitRecipes ? await recipeArtifacts(digests) : undefined;
  // Rivet keeps no attachments yet, so an upload is refused with a clear error.
  const file = { inputId: randomUUID(), name: "brief.txt", mediaType: "text/plain", bytes: Buffer.from("brief") };
  const upload = await outcome(() => api.sessions.upload(five.chats[0] ?? "", file));
  assert.equal(upload.status, 409);
  assert.equal(upload.code, "operation.unsupported");
  const cancel = await cancelOne(five.chats[4] ?? "", five.chats[0] ?? "", five.markers);
  return {
    digests,
    recipeArtifacts: artifacts,
    sessions: { chats: five.chats, old: old.session, markers: five.markers },
    cli: five.cli,
    old,
    upload,
    cancel,
    history: await history(five.chats, five.markers),
    otherTenant: await otherTenant(five.chats[0] ?? ""),
  };
}

// After a controller restart every chat continues with its own history and its own revision.
async function resume() {
  const { chats, old, markers } = check.sessions ?? { chats: [], old: "", markers: {} };
  for (const chat of chats) {
    const session = await api.sessions.get(chat);
    if (session.state === "closed") continue;
    assert.equal(
      await answer(chat, check.prompts.recall),
      `You asked me to write note.txt containing: ${markers[chat]}`,
    );
    assert.equal(await answer(chat, check.prompts.whoami), cliOutput("2.0.0", "alice", chat));
  }
  assert.equal(await answer(old, check.prompts.version), "Ran: stand-in 1.0.0");
  return { resumed: chats.length + 1 };
}

const [command, target = "", text = ""] = process.argv.slice(2);
let result: unknown;
if (command === "start") result = await start();
else if (command === "recipes") result = await pinnedRecipes();
else if (command === "resume") result = await resume();
else if (command === "create")
  result = await api.sessions.create({ sessionId: randomUUID(), profile: target, owner: "alice", group: "team-1" });
else if (command === "ask") result = { answer: await answer(target, text) };
else if (command === "close") result = await api.sessions.close(target);
else if (command === "purge") {
  await api.sessions.purge(target);
  result = await waitFor(async () => {
    const receipt = await api.sessions.purge(target);
    return receipt.state === "completed" ? receipt : undefined;
  }, "purge");
} else throw new Error(`unknown command ${command}`);
// Proves the SDK came from the installed package, not a workspace checkout.
console.log(JSON.stringify({ sdk: import.meta.resolve("@pstdio/pocketcoder-sdk"), result }));
