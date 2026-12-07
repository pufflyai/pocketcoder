import { AgentSandboxSpecSchema } from "@pstdio/pocketcoder-contracts";
import { actor } from "rivetkit";
import { db } from "rivetkit/db";
import { installedWorker } from "./installed";
import { actorDatabase } from "./storage/actor-database";
import { startWorkspaceRuntime } from "./workspace-runtime";

type LaunchInput = { launch: unknown; ceilingAt: string; sandbox?: unknown };
type Runtime = ReturnType<typeof startWorkspaceRuntime>;

// The launch input reaches only onCreate. onWake runs next in the same process, so it waits here.
const launches = new Map<string, LaunchInput>();
const runtimes = new Map<string, Runtime>();
// Worker loopback ports every agent may reach, such as a local package mirror in a test. Production
// workers leave this unset.
const loopbackPorts = (process.env.POCKETCODER_WORKER_LOOPBACK_PORTS ?? "").split(",").filter(Boolean).map(Number);
const MAX_TIMER_MS = 2 ** 31 - 1;

function stopAtCeiling(runtime: Awaited<Runtime>, ceilingAt: string) {
  const deadline = Date.parse(ceilingAt);
  let timer: ReturnType<typeof setTimeout>;
  function schedule() {
    const remaining = deadline - Date.now();
    if (!(remaining > 0)) {
      void runtime.stop("deadline");
      return;
    }
    timer = setTimeout(schedule, Math.min(remaining, MAX_TIMER_MS));
  }
  schedule();
  return () => clearTimeout(timer);
}

// One actor per workspace. The controller creates it with the launch input and destroys it on stop.
export const workspace = actor({
  // The producer journal and Pi's conversations live here, so they survive a worker restart.
  db: db(),
  onCreate: (c, input: LaunchInput) => {
    launches.set(c.actorId, input);
  },
  onWake: (c) => {
    const input = launches.get(c.actorId);
    launches.delete(c.actorId);
    // A restarted actor has no launch input and its registration secret is spent, so it can never
    // serve its workspace again. It destroys itself, which deletes the old conversations in its
    // storage. Its sessions continue on new compute from the controller's history and saved files.
    if (!input) return c.destroy();
    c.keepAwake(
      (async () => {
        // Kept while it starts, so a destroy during start still ends it once it is up.
        const starting = startWorkspaceRuntime(input.launch, {
          db: actorDatabase(c.db),
          sandbox: input.sandbox ? AgentSandboxSpecSchema.parse(input.sandbox) : undefined,
          loopbackPorts,
        });
        runtimes.set(c.actorId, starting);
        try {
          const runtime = await starting;
          // The controller enforces the current deadline, including any accepted extensions.
          const cancelTimer = stopAtCeiling(runtime, input.ceilingAt);
          const reason = await runtime.ended;
          cancelTimer();
          if (reason !== "closed") c.destroy();
        } catch {
          c.destroy();
        } finally {
          runtimes.delete(c.actorId);
        }
      })(),
    );
  },
  // Rivet waits for the running workspace before it destroys or moves the actor, so end it now.
  onDestroy: async (c) => {
    await (await runtimes.get(c.actorId))?.stop("closed");
  },
  onSleep: async (c) => {
    await (await runtimes.get(c.actorId))?.stop("closed");
  },
  actions: {
    installed: () => installedWorker(),
  },
});
