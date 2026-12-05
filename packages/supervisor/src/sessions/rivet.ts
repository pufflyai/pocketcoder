import { join } from "node:path";
import { SandboxAgent } from "sandbox-agent";
import { local } from "sandbox-agent/local";
import type { SessionRun } from "./producer";
import { publicationInstructions, publicationServer } from "./publication-server";
import { RivetEvents } from "./rivet-events";
import { rivetPiModel } from "./rivet-model";
import { sessionEnvironment } from "./session-env";

function prompt(run: SessionRun, seed: boolean) {
  const parts: string[] = [];
  if (seed && run.priorMessages?.length) {
    parts.push(`Previous conversation:\n${JSON.stringify(run.priorMessages)}\n\nNew message:`);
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

export function rivetRunner(directory: string, env = process.env) {
  const agent = env.RIVET_AGENT ?? "pi";
  const model = env.RIVET_MODEL;
  const cwd = env.RIVET_WORKSPACE ?? "/workspace";
  // Without it the SDK resolves its CLI package, and Bun would fetch an unpinned build at run time.
  const binaryPath = env.SANDBOX_AGENT_BIN;
  if (!binaryPath) throw new Error("Set SANDBOX_AGENT_BIN to the image's pinned sandbox-agent binary.");
  const active = new Map<string, ReturnType<typeof start>>();
  async function start(id: string, first: SessionRun) {
    const sessionEnv = sessionEnvironment(env, id);
    const gateway = agent === "pi" && model ? await rivetPiModel(join(directory, id), model, sessionEnv) : undefined;
    const selection = gateway ? `openai/${model}` : model;
    // The agent process outlives a request, so its publication endpoint follows the running one.
    const turn: { run?: SessionRun } = { run: first };
    const publication = publicationServer(() => turn.run);
    const stopAll = async () => {
      publication?.stop();
      await gateway?.close();
    };
    const sdk = await SandboxAgent.start({
      sandbox: local({
        binaryPath,
        env: { ...gateway?.env, ...publication?.environment },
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
      const session = await sdk.createSession({ id, agent, cwd, ...(selection ? { model: selection } : {}) });
      return { sdk, session, close, turn };
    } catch (error) {
      await close();
      throw error;
    }
  }

  return {
    async run(run: SessionRun) {
      const id = run.identity.conversation_id;
      run.signal.throwIfAborted();
      const existing = active.get(id);
      const ready = existing ?? start(id, run);
      active.set(id, ready);
      const opened = await ready.catch((error) => {
        active.delete(id);
        throw error;
      });
      run.signal.throwIfAborted();
      const { sdk, turn } = opened;
      turn.run = run;
      const session = existing ? await sdk.resumeSession(id) : opened.session;
      run.signal.throwIfAborted();
      const events = new RivetEvents(run.emit);
      const unsubscribe = session.onEvent((event) => {
        if (event.sender === "agent") events.receive(event.payload);
      });
      const stopped = Promise.withResolvers<"canceled">();
      let canceling: Promise<void> | undefined;
      const abort = () => {
        canceling = (async () => {
          // Let Pi abort its model call first. A destroy that never answers must not hold the turn open.
          await Promise.race([sdk.destroySession(id).catch(() => {}), Bun.sleep(3000)]);
          // The next turn starts a fresh process and replays the controller's history.
          if (active.get(id) === ready) active.delete(id);
          await opened.close();
        })();
        void canceling.then(() => stopped.resolve("canceled"), stopped.reject);
      };
      run.signal.addEventListener("abort", abort, { once: true });
      if (run.signal.aborted) abort();
      try {
        const result = await Promise.race([session.prompt(prompt(run, !existing)), stopped.promise]);
        if (result === "canceled" || result.stopReason === "cancelled") return "canceled" as const;
        if (result.stopReason === "refusal") throw new Error("The Rivet agent refused the prompt.");
        events.finalize();
      } catch (error) {
        if (run.signal.aborted) return await stopped.promise;
        throw error;
      } finally {
        unsubscribe();
        if (turn.run === run) turn.run = undefined;
        run.signal.removeEventListener("abort", abort);
        await canceling;
      }
    },
    async close() {
      await Promise.allSettled([...active.values()].map(async (ready) => (await ready).close()));
      active.clear();
    },
  };
}
