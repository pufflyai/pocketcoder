// Live check (PC-226): a consumer CLI pinned in a Rivet workspace recipe, driven through the
// installed SDK. The stand-in CLI runs in the agent's shell with an expiring token from the
// consumer's delegator. Checks five chats, another tenant, the older revision, upload, cancel and
// history; token expiry, rotation on wake, and revocation on close and purge, with the CLI refused
// afterwards; and a controller restart. Run on a host with Docker:
// `bun run example:e2e:rivet-cli-recipe`.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { TemplatePageSchema } from "@pstdio/pocketcoder-contracts";
import { PI_INTERRUPT_PROMPT, RECALL_PROMPT } from "../harnesses/pi/fake-gateway";
import { runPrompt } from "../harnesses/pi/tool-prompts";
import { installClient } from "./installed-client";
import type { CliRecipeCheck } from "./installed-client/cli-recipe-client";
import { waitFor } from "./local-process";
import { CLI_TOKEN_SECONDS, type CliRecipeFixture, cliRecipeFixture } from "./rivet-cli-recipe-fixture";

const PROGRAM = "cli-recipe-client.ts";
type Installed = Awaited<ReturnType<typeof installClient>>;
type Started = { sessions: { chats: string[]; old: string; markers: Record<string, string> } } & Record<
  string,
  unknown
>;

const tokensOf = (live: CliRecipeFixture, sessionId: string) =>
  live.delegator.tokens().filter((token) => token.sessionId === sessionId);

// Runs the 2.0.0 stand-in CLI outside the sandbox with a token the check picks, as someone who
// copied a token out of a workspace would. It must be refused once the token expired or was revoked.
async function cliOutside(live: CliRecipeFixture, credential: string) {
  const directory = await mkdtemp(join(tmpdir(), "pc-stand-in-outside-"));
  try {
    const [, current] = live.packages;
    await writeFile(join(directory, "stand-in.cjs"), current?.script ?? "");
    await writeFile(join(directory, "token"), credential, { mode: 0o600 });
    const env = {
      PATH: process.env.PATH,
      STAND_IN_API_URL: live.delegator.apiUrl,
      STAND_IN_TOKEN_FILE: join(directory, "token"),
    };
    const child = Bun.spawn(["bun", "--no-env-file", join(directory, "stand-in.cjs"), "whoami"], {
      env,
      stdout: "pipe",
    });
    const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return `${stdout.trim()} (exit ${code})`;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

// Each chat ran the CLI with its own tokens, bound to its owner and session.
function tokensPerChat(live: CliRecipeFixture, started: Started) {
  const { chats, old } = started.sessions;
  const seen = new Set<string>();
  for (const sessionId of [...chats, old]) {
    const tokens = tokensOf(live, sessionId);
    assert.ok(tokens.length > 0, `tokens for ${sessionId}`);
    for (const token of tokens) {
      assert.equal(token.owner, "alice");
      assert.ok(!seen.has(token.credential), "no token is shared between chats");
      seen.add(token.credential);
    }
  }
  return { chats: chats.length + 1, tokens: seen.size };
}

// The first token expires; the API and the CLI refuse it. The chat keeps working with a renewed one.
async function expiry(live: CliRecipeFixture, installed: Installed, check: CliRecipeCheck, chat: string) {
  const [first] = tokensOf(live, chat);
  assert.ok(first);
  await waitFor(async () => Date.now() > first.expiresAt, (CLI_TOKEN_SECONDS + 5) * 1000, "token expiry");
  assert.equal(live.delegator.accepts(first.credential), false);
  const outside = await cliOutside(live, first.credential);
  assert.equal(outside, "stand-in 2.0.0 refused (401) (exit 1)");
  const asked = await installed.run(PROGRAM, ["ask", chat, check.prompts.whoami], check);
  assert.equal(asked.result.answer, `Ran: stand-in 2.0.0 owner=alice session=${chat}`);
  const renewed = tokensOf(live, chat).filter((token) => token.generation === first.generation);
  assert.ok(renewed.length > 1, "the worker renewed the token before it expired");
  return { expiredRefused: outside, renewals: renewed.length - 1, afterExpiry: asked.result.answer };
}

// A warm chat's workspace is released when idle. Its next turn wakes a new generation with a new
// token, and the controller revokes the old generation.
async function wake(live: CliRecipeFixture, installed: Installed, check: CliRecipeCheck) {
  const before = (await live.actors()).map((actor) => actor.id);
  const added = async () => (await live.actors()).filter((actor) => !before.includes(actor.id));
  const warm = (await installed.run(PROGRAM, ["create", "cli-warm"], check)).result.sessionId as string;
  const first = await installed.run(PROGRAM, ["ask", warm, check.prompts.whoami], check);
  assert.equal(first.result.answer, `Ran: stand-in 2.0.0 owner=alice session=${warm}`);
  assert.equal((await added()).length, 1);
  await waitFor(async () => (await added()).length === 0, 180_000, "idle workspace released");
  const woken = await installed.run(PROGRAM, ["ask", warm, check.prompts.whoami], check);
  assert.equal(woken.result.answer, `Ran: stand-in 2.0.0 owner=alice session=${warm}`);
  const generations = [...new Set(tokensOf(live, warm).map((token) => token.generation))];
  assert.ok(generations.length >= 2, `generations ${generations}`);
  const oldest = Math.min(...generations);
  assert.ok(live.delegator.revoked(warm) >= oldest, "the old generation was revoked");
  for (const token of tokensOf(live, warm).filter((t) => t.generation === oldest))
    assert.equal(live.delegator.accepts(token.credential), false);
  return { session: warm, generations, revoked: live.delegator.revoked(warm) };
}

// Closing or purging a chat revokes its generation at once: its newest token, still unexpired, is
// refused by the API and by the CLI.
async function revoke(live: CliRecipeFixture, installed: Installed, check: CliRecipeCheck, op: string, chat: string) {
  const newest = tokensOf(live, chat).at(-1);
  assert.ok(newest && newest.expiresAt > Date.now() && live.delegator.accepts(newest.credential));
  const startedAt = Date.now();
  await installed.run(PROGRAM, [op, chat], check);
  await waitFor(async () => live.delegator.revoked(chat) >= newest.generation, 60_000, `${op} revokes`);
  const revokeMs = Date.now() - startedAt;
  const outside = await cliOutside(live, newest.credential);
  assert.ok(newest.expiresAt > Date.now(), `refused before it expired (revoked after ${revokeMs} ms)`);
  assert.equal(outside, "stand-in 2.0.0 refused (401) (exit 1)");
  return { session: chat, refused: outside, revokeMs, secondsLeft: Math.round((newest.expiresAt - Date.now()) / 1000) };
}

let live: CliRecipeFixture | undefined;
let installed: Installed | undefined;
const evidence: Record<string, unknown> = {};
try {
  installed = await installClient([resolve(import.meta.dir, "installed-client", PROGRAM)]);
  live = await cliRecipeFixture({ pinnedGit: process.argv.includes("--git-recipes") });
  const check: CliRecipeCheck = {
    ...live.check,
    prompts: {
      write: "Write note.txt containing: MARKER, then read it back.",
      recall: RECALL_PROMPT,
      hold: PI_INTERRUPT_PROMPT,
      whoami: runPrompt("stand-in whoami"),
      version: runPrompt("stand-in --version"),
    },
  };
  evidence.packages = live.packages.map((pkg) => ({ version: pkg.version, digest: pkg.digest }));
  if (live.pinnedGit) {
    const key = (await readFile(check.keyFile, "utf8")).trim();
    const response = await fetch(`${check.url}/v1/templates`, { headers: { authorization: `Bearer ${key}` } });
    assert.ok(response.ok);
    const catalog = TemplatePageSchema.parse(await response.json()).items;
    assert.deepEqual(
      await installed.cli(["templates", "list", "--json"], { POCKETCODER_URL: check.url, POCKETCODER_KEY: key }),
      catalog,
    );
    assert.deepEqual(
      catalog.map((row) => row.recipe?.packages?.[0]?.digest),
      live.packages.map((pkg) => pkg.digest),
    );
    assert.ok(catalog.every((row) => row.recipe?.provider.kind === "rivet"));
    console.log(JSON.stringify({ gitRecipes: catalog.map((row) => row.recipe?.source.revision) }));
  }
  if (live.pinnedGit && !process.argv.includes("--full")) {
    const pinned = await installed.run(PROGRAM, ["recipes"], check);
    assert.ok(pinned.sdk.startsWith(`file://${installed.directory}/node_modules/`), pinned.sdk);
    await waitFor(async () => (await live?.actors())?.length === 0, 180_000, "no actors left");
    console.log(JSON.stringify({ pinnedRecipes: pinned.result, cleanup: { actors: 0 } }));
  } else {
    const started = (await installed.run(PROGRAM, ["start"], check)) as { sdk: string; result: Started };
    assert.ok(started.sdk.startsWith(`file://${installed.directory}/node_modules/`), started.sdk);
    const { chats, old } = started.result.sessions;
    evidence.start = { ...started.result, tokens: tokensPerChat(live, started.result) };
    console.log(JSON.stringify({ start: evidence.start }, null, 2));

    evidence.expiry = await expiry(live, installed, check, chats[0] as string);
    console.log(JSON.stringify({ expiry: evidence.expiry }));

    await live.stopController();
    await live.startController();
    evidence.restart = (
      await installed.run(PROGRAM, ["resume"], { ...check, sessions: started.result.sessions })
    ).result;
    console.log(JSON.stringify({ restart: evidence.restart }));

    evidence.wake = await wake(live, installed, check);
    console.log(JSON.stringify({ wake: evidence.wake }));

    evidence.close = await revoke(live, installed, check, "close", chats[1] as string);
    evidence.purge = await revoke(live, installed, check, "purge", chats[2] as string);
    console.log(JSON.stringify({ close: evidence.close, purge: evidence.purge }));

    // No CLI token or model lease reached the controller's disk.
    const files = await live.controllerFiles();
    const credentials = [...live.delegator.tokens().map((t) => t.credential), ...live.lease.credentials()];
    for (const credential of credentials)
      assert.ok(!files.some((file) => file.includes(credential)), "a token was persisted");
    evidence.persisted = { credentialsChecked: credentials.length, files: files.length };

    // Closing the remaining chats leaves no actor on the Engine.
    const other = { ...check, keyFile: check.otherKeyFile };
    for (const chat of [chats[0], chats[3], chats[4], old, (evidence.wake as { session: string }).session])
      await installed.run(PROGRAM, ["close", chat as string], check);
    const own = (started.result.otherTenant as { own: string }).own;
    await installed.run(PROGRAM, ["close", own], other);
    await waitFor(async () => (await live?.actors())?.length === 0, 180_000, "no actors left");
    evidence.cleanup = { actors: 0 };
    console.log(JSON.stringify({ persisted: evidence.persisted, cleanup: evidence.cleanup }));
  }
} catch (error) {
  for (const line of live?.logs() ?? []) console.error(line);
  throw error;
} finally {
  await live?.close();
  await installed?.close();
}
