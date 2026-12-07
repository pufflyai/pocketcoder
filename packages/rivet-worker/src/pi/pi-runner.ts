// Pi behind the session producer's runner interface. One Pi Durable harness per workspace keeps every
// conversation in the actor's database; each conversation has its own history and working folder.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import { createModels } from "@earendil-works/pi-ai";
import { type ConversationId, createRegistry, Harness } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import type { SessionRun } from "@pstdio/pocketcoder-supervisor/embedded";
import { sandboxEnv } from "@rivet-dev/sandbox-adapter/pi";
import { WORKSPACE_ROOT, type WorkspaceSandbox } from "../sandbox/agentos-sandbox";
import { type ModelGateway, providerOf, sessionProvider } from "./model-gateway";
import { emitTurn, readTurnEntries } from "./turn-events";

const context = BACKGROUND_CONTEXT;

export async function openPiRunner(db: SqliteDatabase, workspace: WorkspaceSandbox, gateway: ModelGateway) {
  const models = createModels();
  const registry = createRegistry();
  registry.install(CodingTools);
  const harness = await Harness.open(
    await SqliteStorage.open(db, { prefix: "pi_" }),
    {
      models,
      registry,
      env: ({ cwd }) => sandboxEnv(async () => workspace.sandbox, { id: "workspace", root: WORKSPACE_ROOT, cwd }),
    },
    context,
  );
  await db.exec(
    "CREATE TABLE IF NOT EXISTS pocketcoder_conversations (conversation_id TEXT PRIMARY KEY, pi_id INTEGER NOT NULL) STRICT",
  );

  // Reuse the Pi conversation mapped to this PocketCoder conversation.
  async function conversationOf(id: string) {
    const known = await db.get<{ pi_id: number }>(
      "SELECT pi_id FROM pocketcoder_conversations WHERE conversation_id = ?",
      id,
    );
    const existing = known && (await harness.conversation(known.pi_id as ConversationId, context));
    if (existing) return existing;
    const cwd = `${WORKSPACE_ROOT}/${id}`;
    await workspace.sandbox.mkdir(cwd);
    const conversation = await harness.createConversation(
      { ownership: { kind: "ownerless" }, agent: { model: { provider: providerOf(id), modelId: gateway.model }, cwd } },
      context,
    );
    await db.run(
      "INSERT INTO pocketcoder_conversations (conversation_id, pi_id) VALUES (?, ?) ON CONFLICT (conversation_id) DO UPDATE SET pi_id = excluded.pi_id",
      id,
      conversation.id,
    );
    return conversation;
  }

  async function run(run: SessionRun) {
    const id = run.identity.conversation_id;
    models.setProvider(sessionProvider(gateway, id, (path) => workspace.sandbox.readFile(path)));
    const conversation = await conversationOf(id);
    const abort = () => void conversation.abort(context).catch(() => {});
    run.signal.addEventListener("abort", abort, { once: true });
    try {
      // Creating a conversation can finish after the request was canceled, before Pi stores any input.
      const needsHistory =
        !!run.priorMessages?.length && !(await conversation.entries({}, 1, undefined, context)).items.length;
      run.signal.throwIfAborted();
      const submission = await conversation.submit(
        { type: "input", content: prompt(run, needsHistory), requestId: run.acceptance.execution.requestId },
        context,
      );
      if (run.signal.aborted) await conversation.abort(context);
      const settled = await submission.wait(context);
      if (run.signal.aborted) return "canceled" as const;
      if (settled.status !== "done" || settled.type !== "input")
        throw new Error(`Pi left the request unanswered: ${settled.status === "unanswered" ? settled.reason : ""}`);
      const entries = await readTurnEntries(conversation, settled.entry, settled.answer, run.signal);
      if (run.signal.aborted) return "canceled" as const;
      emitTurn(entries, run.emit);
    } finally {
      run.signal.removeEventListener("abort", abort);
    }
  }

  return { run, close: () => harness.close(context) };
}

// A conversation new to this workspace starts from the controller's history, for example after it
// moved to new compute. Later turns use the history Pi keeps itself.
function prompt(run: SessionRun, needsHistory: boolean) {
  const message = String(run.acceptance.input.message);
  if (!needsHistory) return message;
  return `Previous conversation:\n${JSON.stringify(run.priorMessages)}\n\nNew message:\n${message}`;
}
