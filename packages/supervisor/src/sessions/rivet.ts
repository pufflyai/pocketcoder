import { join } from "node:path";
import type { PriorMessage } from "@pstdio/pocketcoder-contracts";
import { SandboxAgent } from "sandbox-agent";
import { local } from "sandbox-agent/local";
import type { SessionRun } from "./producer";
import { publicationInstructions, publicationServer } from "./publication-server";
import { saveRecoveryPoint } from "./recovery-point";
import { RivetEvents } from "./rivet-events";
import { rivetPiModel } from "./rivet-model";
import { prepareSessionDirectory, recordSessionDirectory } from "./session-directory";
import { sessionEnvironment } from "./session-env";

function prompt(run: SessionRun, history: PriorMessage[] | undefined) {
  const parts: string[] = [];
  if (history?.length) {
    parts.push(`Previous conversation:\n${JSON.stringify(history)}\n\nNew message:`);
  }
  parts.push(String(run.acceptance.input.message) + publicationInstructions(run));
  if (run.inputDirectory && run.acceptance.inputs.objects.length) {
    parts.push("Read the attached files at these read-only paths:");
    parts.push(
      ...run.acceptance.inputs.objects.map(
        (file) => `${run.inputDirectory}/${file.fileId} (${JSON.stringify(file.name)})`,
      ),
    );
  }
  return [{ type: "text" as const, text: parts.join("\n") }];
}

// A failed save keeps the previous point authoritative; the turn itself still completed.
async function saveTurn(directory: string, state: string, run: SessionRun) {
  if (!run.recovery) return undefined;
  await recordSessionDirectory(state, run.recovery.generation);
  try {
    return { recoveryPoint: await saveRecoveryPoint(directory, run.recovery, run.signal) };
  } catch (error) {
    console.error(`recovery point not saved: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

function rivetTurnCancellation(signal: AbortSignal, cancel: () => Promise<unknown>, close: () => Promise<void>) {
  const stopped = Promise.withResolvers<"canceled">();
  let canceling: Promise<void> | undefined;
  const abort = () => {
    canceling = (async () => {
      // Let Pi abort its model call first. A destroy that never answers must not hold the turn open.
      await Promise.race([cancel().catch(() => {}), Bun.sleep(3000)]);
      await close();
    })();
    void canceling.then(() => stopped.resolve("canceled"), stopped.reject);
  };
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  return {
    stopped: stopped.promise,
    async dispose() {
      signal.removeEventListener("abort", abort);
      await canceling;
    },
  };
}

export function rivetRunner(directory: string, env = process.env) {
  const agent = env.RIVET_AGENT ?? "pi";
  const model = env.RIVET_MODEL;
  const cwd = env.RIVET_WORKSPACE ?? "/workspace";
  // Without it the SDK resolves its CLI package, and Bun would fetch an unpinned build at run time.
  const binaryPath = env.SANDBOX_AGENT_BIN;
  if (!binaryPath) throw new Error("Set SANDBOX_AGENT_BIN to the image's pinned sandbox-agent binary.");
  const active = new Map<string, { started: ReturnType<typeof start>; generation: number | undefined }>();
  const directoryState = (id: string) => join(directory, `${id}.files.json`);
  async function start(id: string, first: SessionRun) {
    const initialHistory = await prepareSessionDirectory(join(cwd, id), directoryState(id), first);
    first.signal.throwIfAborted();
    const sessionEnv = sessionEnvironment(env, id);
    const gateway = agent === "pi" && model ? await rivetPiModel(join(directory, id), model, sessionEnv) : undefined;
    const selection = gateway ? `openai/${model}` : model;
    // The agent process outlives a request, so its publication endpoint follows the running one.
    const turn: { run?: SessionRun } = {};
    const publication = publicationServer(() => turn.run);
    const stopAll = async () => {
      publication.stop();
      await gateway?.close();
    };
    const sdk = await SandboxAgent.start({
      sandbox: local({
        binaryPath,
        env: { ...gateway?.env, ...publication.environment },
      }),
    }).catch(async (error) => {
      await stopAll();
      throw error;
    });
    const close = async () => {
      // A pending cancel can reset the ACP receive stream if sandbox-agent stops first.
      try {
        await sdk.dispose();
      } finally {
        try {
          await sdk.destroySandbox();
        } finally {
          await stopAll();
        }
      }
    };
    try {
      const session = await sdk.createSession({
        id,
        agent,
        cwd: join(cwd, id),
        ...(selection ? { model: selection } : {}),
      });
      return { sdk, session, close, turn, initialHistory };
    } catch (error) {
      await close();
      throw error;
    }
  }

  async function beginTurn(run: SessionRun) {
    const id = run.identity.conversation_id;
    run.signal.throwIfAborted();
    const generation = run.recovery?.generation;
    let existing = active.get(id);
    if (existing && generation !== undefined && existing.generation !== generation) {
      active.delete(id);
      await (await existing.started).close();
      existing = undefined;
    }
    const current = existing ?? { started: start(id, run), generation };
    active.set(id, current);
    const opened = await current.started.catch((error) => {
      active.delete(id);
      throw error;
    });
    const discard = async () => {
      // The next turn starts a fresh process and replays the controller's history.
      if (active.get(id) === current) active.delete(id);
      await opened.close();
    };
    if (run.signal.aborted) {
      if (!existing) await discard();
      return null;
    }
    return { id, opened, resume: Boolean(existing), discard };
  }

  return {
    async run(run: SessionRun) {
      const started = await beginTurn(run);
      if (!started) return "canceled" as const;
      const { id, opened, resume, discard } = started;
      const { sdk, turn } = opened;
      turn.run = run;
      const session = resume ? await sdk.resumeSession(id) : opened.session;
      run.signal.throwIfAborted();
      const events = new RivetEvents(run.emit);
      const unsubscribe = session.onEvent((event) => {
        if (event.sender === "agent") events.receive(event.payload);
      });
      const cancellation = rivetTurnCancellation(run.signal, () => sdk.destroySession(id), discard);
      try {
        const result = await Promise.race([
          session.prompt(prompt(run, resume ? undefined : opened.initialHistory)),
          cancellation.stopped,
        ]);
        if (result === "canceled" || result.stopReason === "cancelled") return "canceled" as const;
        if (result.stopReason === "refusal") throw new Error("The Rivet agent refused the prompt.");
        events.finalize();
        return await saveTurn(join(cwd, id), directoryState(id), run);
      } catch (error) {
        if (run.signal.aborted) return await cancellation.stopped;
        throw error;
      } finally {
        unsubscribe();
        if (turn.run === run) turn.run = undefined;
        await cancellation.dispose();
      }
    },
    async close() {
      await Promise.allSettled([...active.values()].map(async ({ started }) => (await started).close()));
      active.clear();
    },
  };
}
