// Live check: one installed client, built only on the packed SDK and CLI, drives managed sessions
// on lightweight Rivet actor workspaces and on full-Linux E2B VMs through the same public contract.
// Pi calls the deterministic Pi model fixture through the lease gateway; no real model key is used.
// The host needs Docker for the Rivet Engine and everything e2b-live-fixture.ts lists.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Sandbox } from "e2b";
import { PI_INTERRUPT_PROMPT, turnStarts } from "../harnesses/pi/fake-gateway";
import { e2bLiveFixture, writePrincipals } from "./e2b-live-fixture";
import { installClient } from "./installed-client";
import type { ClientCheck } from "./installed-client/managed-client";
import { rivetController } from "./rivet-live-fixture";

const PROGRAM = "managed-client.ts";
const live = await e2bLiveFixture();
const evidence: Record<string, unknown> = {};

// The model repeats the last diagnostic token it finds in the conversation it is sent.
function prompts(name: string) {
  const marker = `pocketcoder-doctor-${randomUUID()}`;
  return {
    write: `Write ${name}.txt containing: ${marker}, then read it back.`,
    marker,
    recall: "Repeat the earlier diagnostic token.",
    recalled: marker,
    hold: PI_INTERRUPT_PROMPT,
  };
}

// E2B VMs launched for one workspace, on the whole E2B team.
async function e2bVmsFor(workspaceId: string) {
  const query = { metadata: { "pocketcoder-workspace-id": workspaceId } };
  return (await Sandbox.list({ ...live.connection, query }).nextItems()).length;
}

// Runs the client's scenarios, reads the session back with the installed CLI from a new process,
// then continues the same public session ID from another new client process.
async function exercise(installed: Awaited<ReturnType<typeof installClient>>, check: ClientCheck) {
  const started = await installed.run(PROGRAM, ["start"], check);
  assert.ok(started.sdk.startsWith(`file://${installed.directory}/node_modules/`), started.sdk);
  assert.equal(turnStarts(live.modelRequests, check.prompts.write), 1, "the replayed request reached the model once");
  const env = { POCKETCODER_URL: check.url, POCKETCODER_KEY: (await readFile(check.keyFile, "utf8")).trim() };
  const a = started.sessions.a as string;
  const session = await installed.cli(["sessions", "get", "--session", a], env);
  const request = await installed.cli(
    ["sessions", "request", "--session", a, "--request", started.write.requestId],
    env,
  );
  assert.equal(request.outcome, "completed");
  const reconnected = await installed.run(PROGRAM, ["reconnect"], { ...check, session: a });
  return { ...started, cli: { session: session.state, request: request.outcome }, reconnected };
}

let rivet: Awaited<ReturnType<typeof rivetController>> | undefined;
let installed: Awaited<ReturnType<typeof installClient>> | undefined;
try {
  installed = await installClient([resolve(import.meta.dir, "installed-client", PROGRAM)]);
  const scopes = ["templates:read", "previews:open"];
  rivet = await rivetController(resolve(live.tempDir, "rivet"), live.lease, ["consumer", "other"], scopes);
  const rivetCheck = {
    url: rivet.baseUrl,
    keyFile: rivet.keyFiles.consumer as string,
    otherKeyFile: rivet.keyFiles.other as string,
    template: rivet.templateName,
    provider: "rivet",
    prompts: prompts("rivet"),
  };
  evidence.rivet = await exercise(installed, rivetCheck);
  // The provider inventory: both sibling sessions share one actor, and no E2B VM exists for it.
  const actors = await rivet.actors();
  assert.equal(actors.length, 1, JSON.stringify(actors));
  const [actor] = actors;
  assert.equal(await e2bVmsFor(actor?.workspaceId as string), 0);
  evidence.rivetInventory = { actors: actors.map((a) => a.ref.id), e2bVms: 0 };
  console.log(JSON.stringify({ rivet: evidence.rivet, rivetInventory: evidence.rivetInventory }));

  const template = await live.rivetTemplate();
  const directory = resolve(live.tempDir, "e2b");
  await mkdir(directory);
  const principals = await writePrincipals(directory, live.lease, template.name, {
    names: ["consumer", "other"],
    revoke: false,
    profile: {},
    scopes: ["templates:read"],
  });
  const { baseUrl } = await live.startController(template.directory, {
    POCKETCODER_PRINCIPALS_FILE: principals.principalsFile,
  });
  evidence.e2b = await exercise(installed, {
    url: baseUrl,
    keyFile: principals.keyFiles.consumer as string,
    otherKeyFile: principals.keyFiles.other as string,
    template: template.name,
    provider: "e2b",
    prompts: prompts("e2b"),
  });
  // The E2B launch used one VM and no Rivet actor.
  const vms = await live.vms();
  assert.equal(vms.length, 1);
  assert.deepEqual(
    (await rivet.actors()).map((a) => a.ref.id),
    actors.map((a) => a.ref.id),
  );
  evidence.e2bInventory = { vms: vms.map((vm) => vm.sandboxId), rivetActors: actors.length };

  // Pi reached the model only with expiring session leases. The model fixture accepts only the
  // gateway's upstream bearer, which no workspace holds.
  const leased = new Set(live.lease.leases().map((row) => row.sessionId));
  for (const phase of [evidence.rivet, evidence.e2b] as { sessions: Record<string, string> }[])
    for (const sessionId of Object.values(phase.sessions)) assert.ok(leased.has(sessionId), `lease for ${sessionId}`);
  evidence.leases = { sessions: leased.size, modelCalls: live.modelRequests.length };
  console.log(JSON.stringify({ revision: await live.revision(), template: template.alias, ...evidence }, null, 2));
} catch (error) {
  for (const line of rivet?.logs() ?? []) console.error(line);
  throw error;
} finally {
  await rivet?.close();
  await installed?.close();
  await live.close();
}
