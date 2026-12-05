// Pi behind the session producer's runner interface. One Pi Durable harness per workspace keeps every
// conversation in the actor's database; each conversation has its own history and working folder.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import { createModels } from "@earendil-works/pi-ai";
import { type ConversationId, createRegistry, Harness } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import type { RecoveryRestoreGrant } from "@pstdio/pocketcoder-contracts";
import { type SessionRun, SessionRunError } from "@pstdio/pocketcoder-supervisor/embedded";
import type { Sandbox } from "@rivet-dev/sandbox-adapter";
import { sandboxEnv } from "@rivet-dev/sandbox-adapter/pi";
import { WORKSPACE_ROOT, type WorkspaceSandbox } from "../sandbox/agentos-sandbox";
import { remoteSandbox } from "../sandbox/remote-sandbox";
import { installSessionFolder, saveSessionFolder } from "../sandbox/session-folders";
import { sessionShellEnv, withShellEnv } from "../sandbox/session-shell";
import { type ModelGateway, providerOf, sessionProvider } from "./model-gateway";
import { emitTurn } from "./turn-events";

const context = BACKGROUND_CONTEXT;

// shellEnv is the template packages' environment for every command the agent runs in the sandbox.
export async function openPiRunner(
  db: SqliteDatabase,
  workspace: WorkspaceSandbox,
  gateway: ModelGateway,
  shellEnv: Record<string, string> = {},
) {
  const models = createModels();
  const registry = createRegistry();
  registry.install(CodingTools);
  // Conversations whose current turn works in a workspace on another controller. Pi builds a
  // conversation's environment at each use, so each turn picks its own target.
  const attached = new Map<ConversationId, Sandbox>();
  // Each conversation's own sandbox view, with its session's lease paths in the shell environment.
  const shells = new Map<ConversationId, Sandbox>();
  const harness = await Harness.open(
    await SqliteStorage.open(db, { prefix: "pi_" }),
    {
      models,
      registry,
      env: ({ conversationId, cwd }) => {
        const remote = attached.get(conversationId);
        if (remote) return sandboxEnv(async () => remote, { id: "target", root: remote.cwd });
        const shell = shells.get(conversationId) ?? workspace.sandbox;
        return sandboxEnv(async () => shell, { id: "workspace", root: WORKSPACE_ROOT, cwd });
      },
    },
    context,
  );
  await db.exec(
    "CREATE TABLE IF NOT EXISTS pocketcoder_conversations (conversation_id TEXT PRIMARY KEY, pi_id INTEGER NOT NULL) STRICT",
  );

  // A conversation new to this VM starts from its last saved turn, if the controller sent one.
  // A folder that already exists is never overwritten.
  async function prepareFolder(cwd: string, restore?: RecoveryRestoreGrant) {
    if (await workspace.sandbox.exists(cwd)) return;
    if (!restore) return workspace.sandbox.mkdir(cwd);
    try {
      await installSessionFolder(workspace.filesystem, cwd, restore);
    } catch (error) {
      // The point stays committed, so the next request tries the restore again.
      await workspace.filesystem.remove(cwd, { recursive: true }).catch(() => {});
      throw new SessionRunError("restore_failed", `Could not restore the session's files: ${String(error)}`);
    }
  }

  // Returns the Pi conversation of a PocketCoder conversation, and whether it was just created.
  async function conversationOf(id: string, restore?: RecoveryRestoreGrant) {
    const known = await db.get<{ pi_id: number }>(
      "SELECT pi_id FROM pocketcoder_conversations WHERE conversation_id = ?",
      id,
    );
    const existing = known && (await harness.conversation(known.pi_id as ConversationId, context));
    if (existing) return { conversation: existing, created: false };
    const cwd = `${WORKSPACE_ROOT}/${id}`;
    await prepareFolder(cwd, restore);
    const conversation = await harness.createConversation(
      { ownership: { kind: "ownerless" }, agent: { model: { provider: providerOf(id), modelId: gateway.model }, cwd } },
      context,
    );
    await db.run(
      "INSERT INTO pocketcoder_conversations (conversation_id, pi_id) VALUES (?, ?) ON CONFLICT (conversation_id) DO UPDATE SET pi_id = excluded.pi_id",
      id,
      conversation.id,
    );
    return { conversation, created: true };
  }

  async function run(run: SessionRun) {
    const id = run.identity.conversation_id;
    models.setProvider(sessionProvider(gateway, id, (path) => workspace.sandbox.readFile(path)));
    const { conversation, created } = await conversationOf(id, run.restore);
    shells.set(conversation.id, withShellEnv(workspace.sandbox, sessionShellEnv(shellEnv, id)));
    if (run.target) attached.set(conversation.id, remoteSandbox(run.target));
    else attached.delete(conversation.id);
    run.signal.throwIfAborted();
    const submission = await conversation.submit(
      { type: "input", content: prompt(run, created), requestId: run.acceptance.execution.requestId },
      context,
    );
    const abort = () => void conversation.abort(context);
    run.signal.addEventListener("abort", abort, { once: true });
    try {
      const settled = await submission.wait(context);
      if (run.signal.aborted) return "canceled" as const;
      if (settled.status !== "done" || settled.type !== "input")
        throw new Error(`Pi left the request unanswered: ${settled.status === "unanswered" ? settled.reason : ""}`);
      const page = await conversation.entries(
        { minEntryId: settled.entry, maxEntryId: settled.answer },
        1000,
        undefined,
        context,
      );
      emitTurn(page.items, run.emit);
    } finally {
      run.signal.removeEventListener("abort", abort);
    }
    return saveTurn(`${WORKSPACE_ROOT}/${id}`, run);
  }

  // A failed save keeps the previous point authoritative; the turn itself still completed.
  async function saveTurn(cwd: string, run: SessionRun) {
    if (!run.recovery) return;
    try {
      return { recoveryPoint: await saveSessionFolder(workspace.filesystem, cwd, run.recovery, run.signal) };
    } catch (error) {
      console.error(`recovery point not saved: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return { run, close: () => harness.close(context) };
}

// A conversation new to this workspace starts from the controller's history, for example after it
// moved to new compute. Later turns use the history Pi keeps itself.
function prompt(run: SessionRun, created: boolean) {
  const message = String(run.acceptance.input.message);
  if (!created || !run.priorMessages?.length) return message;
  return `Previous conversation:\n${JSON.stringify(run.priorMessages)}\n\nNew message:\n${message}`;
}
