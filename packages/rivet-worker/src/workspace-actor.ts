import { actor } from "rivetkit";
import { installedWorker } from "./installed";
import { startWorkspaceRuntime } from "./workspace-runtime";

type LaunchInput = { launch: unknown; deadlineAt: string };
type Runtime = Awaited<ReturnType<typeof startWorkspaceRuntime>>;

// The launch input reaches only onCreate. onWake runs next in the same process, so it waits here.
const launches = new Map<string, LaunchInput>();
const runtimes = new Map<string, Runtime>();

// One actor per workspace. The controller creates it with the launch input and destroys it on stop.
export const workspace = actor({
  onCreate: (c, input: LaunchInput) => {
    launches.set(c.actorId, input);
  },
  onWake: (c) => {
    const input = launches.get(c.actorId);
    launches.delete(c.actorId);
    // A restarted actor has no launch input and its registration secret is spent, so it stays idle
    // and the controller treats the workspace as lost. Step 3 keeps the reconnect state in actor storage.
    if (!input) return;
    c.keepAwake(
      (async () => {
        const runtime = await startWorkspaceRuntime(input.launch);
        runtimes.set(c.actorId, runtime);
        const deadline = setTimeout(() => void runtime.stop("deadline"), Date.parse(input.deadlineAt) - Date.now());
        const reason = await runtime.ended;
        clearTimeout(deadline);
        runtimes.delete(c.actorId);
        if (reason !== "closed") c.destroy();
      })(),
    );
  },
  // Rivet waits for the running workspace before it destroys or moves the actor, so end it now.
  onDestroy: async (c) => {
    await runtimes.get(c.actorId)?.stop("closed");
  },
  onSleep: async (c) => {
    await runtimes.get(c.actorId)?.stop("closed");
  },
  actions: {
    installed: () => installedWorker(),
  },
});
