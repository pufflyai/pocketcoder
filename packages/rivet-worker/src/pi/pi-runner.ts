// Pi behind the session producer's runner interface. One Pi Durable harness per workspace keeps every
// conversation in the actor's database; each conversation has its own history and working folder.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import { createModels } from "@earendil-works/pi-ai";
import { type ConversationId, createRegistry, Harness } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import type { PriorMessage, RecoveryRestoreGrant } from "@pstdio/pocketcoder-contracts";
import { type SessionRun, SessionRunError } from "@pstdio/pocketcoder-supervisor/embedded";
import type { Sandbox } from "@rivet-dev/sandbox-adapter";
import { sandboxEnv } from "@rivet-dev/sandbox-adapter/pi";
import { WORKSPACE_ROOT, type WorkspaceSandbox } from "../sandbox/agentos-sandbox";
import { remoteSandbox } from "../sandbox/remote-sandbox";
import { installSessionFolder, saveSessionFolder } from "../sandbox/session-folders";
import { stageSessionInputs } from "../sandbox/session-inputs";
import { sessionShellEnv, withShellEnv } from "../sandbox/session-shell";
import { installAgentContent, templateSkills } from "./agent-content";
import { type ModelGateway, providerOf, sessionProvider } from "./model-gateway";
import { sessionTools } from "./session-tools";
import { emitTurn, readTurnEntries } from "./turn-events";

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
  const skills = workspace.agentContent?.skills;
  if (skills && Object.keys(skills).length) registry.install(templateSkills(skills));
  const activeTurns = new Map<ConversationId, SessionRun>();
  registry.install(sessionTools(activeTurns, workspace.evaluate));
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

  // Keep the restored history cutoff until Pi records its first input.
  const pendingHistory = new Map<ConversationId, PriorMessage[]>();

  // A conversation new to this VM starts from its last saved turn, if the controller sent one.
  // A folder that already exists is never overwritten.
  async function prepareFolder(cwd: string, restore: RecoveryRestoreGrant | undefined, signal: AbortSignal) {
    signal.throwIfAborted();
    if (await workspace.sandbox.exists(cwd)) return false;
    if (!restore) {
      await workspace.sandbox.mkdir(cwd);
      return false;
    }
    try {
      await installSessionFolder(workspace.filesystem, cwd, restore, signal);
      signal.throwIfAborted();
      return true;
    } catch (error) {
      // The point stays committed, so the next request can try again.
      await workspace.filesystem.remove(cwd, { recursive: true }).catch(() => {});
      signal.throwIfAborted();
      throw new SessionRunError("restore_failed", `Could not restore the session's files: ${String(error)}`);
    }
  }

  async function conversationOf(id: string, run: SessionRun) {
    const known = await db.get<{ pi_id: number }>(
      "SELECT pi_id FROM pocketcoder_conversations WHERE conversation_id = ?",
      id,
    );
    const existing = known && (await harness.conversation(known.pi_id as ConversationId, context));
    if (existing) return existing;
    const cwd = `${WORKSPACE_ROOT}/${id}`;
    const restored = await prepareFolder(cwd, run.restore, run.signal);
    const instructions = await installAgentContent(workspace, cwd, gateway.instructions);
    const conversation = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: { model: { provider: providerOf(id), modelId: gateway.model }, cwd, instructions },
      },
      context,
    );
    if (restored) pendingHistory.set(conversation.id, run.restorePriorMessages ?? []);
    await db.run(
      "INSERT INTO pocketcoder_conversations (conversation_id, pi_id) VALUES (?, ?) ON CONFLICT (conversation_id) DO UPDATE SET pi_id = excluded.pi_id",
      id,
      conversation.id,
    );
    return conversation;
  }

  async function run(run: SessionRun) {
    const id = run.identity.conversation_id;
    if (run.target && run.requestInputIds?.length)
      throw new SessionRunError(
        "inputs_unavailable",
        "This request includes inputs but its tools run on an attached target.",
      );
    const inputs = run.target ? [] : run.acceptance.inputs.objects;
    if (inputs.length && !run.inputGrant)
      throw new SessionRunError("inputs_unavailable", "This Rivet turn cannot mount the accepted inputs.");
    const staged =
      run.inputGrant && inputs.length
        ? await stageSessionInputs(workspace.filesystem, id, run.inputGrant, inputs, run.signal)
        : undefined;
    try {
      return await runTurn(run, id, staged?.directory);
    } finally {
      await staged?.close();
    }
  }

  async function runTurn(run: SessionRun, id: string, inputDirectory?: string) {
    models.setProvider(sessionProvider(gateway, id, (path) => workspace.sandbox.readFile(path)));
    const conversation = await conversationOf(id, run);
    const env = sessionShellEnv(shellEnv, id);
    if (inputDirectory) env.POCKETCODER_INPUT_DIR = inputDirectory;
    shells.set(conversation.id, withShellEnv(workspace.sandbox, env));
    if (run.target) attached.set(conversation.id, remoteSandbox(run.target));
    else attached.delete(conversation.id);
    activeTurns.set(conversation.id, run);
    const abort = () => void conversation.abort(context).catch(() => {});
    run.signal.addEventListener("abort", abort, { once: true });
    try {
      // Creating a conversation can finish after the request was canceled, before Pi stores any input.
      const history = pendingHistory.get(conversation.id) ?? run.priorMessages;
      const seed = history?.length && !(await conversation.entries({}, 1, undefined, context)).items.length;
      run.signal.throwIfAborted();
      const submission = await conversation.submit(
        {
          type: "input",
          content: prompt(run, seed ? history : undefined, inputDirectory),
          requestId: run.acceptance.execution.requestId,
        },
        context,
      );
      if (run.signal.aborted) await conversation.abort(context);
      const settled = await submission.wait(context);
      if (settled.status === "done" && settled.type === "input") pendingHistory.delete(conversation.id);
      if (run.signal.aborted) return "canceled" as const;
      if (settled.status !== "done" || settled.type !== "input")
        throw new Error(`Pi left the request unanswered: ${settled.status === "unanswered" ? settled.reason : ""}`);
      const entries = await readTurnEntries(conversation, settled.entry, settled.answer, run.signal);
      if (run.signal.aborted) return "canceled" as const;
      emitTurn(entries, run.emit);
    } finally {
      activeTurns.delete(conversation.id);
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
function prompt(run: SessionRun, priorMessages: PriorMessage[] | undefined, inputDirectory?: string) {
  const context = [];
  if (priorMessages?.length) context.push(`Previous conversation:\n${JSON.stringify(priorMessages)}`);
  if (inputDirectory) {
    context.push(
      `Read-only session inputs are in ${inputDirectory}. Read manifest.json in that folder for file names and IDs.`,
    );
  }
  const message = String(run.acceptance.input.message);
  return context.length ? `${context.join("\n\n")}\n\nNew message:\n${message}` : message;
}
