import { AgentSandboxSpecSchema } from "@pstdio/pocketcoder-contracts";
import { actor } from "rivetkit";
import { db } from "rivetkit/db";
import { installedWorker } from "./installed";
import { actorDatabase } from "./storage/actor-database";
import { startWorkspaceRuntime } from "./workspace-runtime";

type LaunchInput = { launch: unknown; deadlineAt: string; sandbox?: unknown };
type Runtime = ReturnType<typeof startWorkspaceRuntime>;

// The launch input reaches only onCreate. onWake runs next in the same process, so it waits here.
const launches = new Map<string, LaunchInput>();
const runtimes = new Map<string, Runtime>();
// Worker loopback ports every agent may reach, such as a local package mirror in a test. Production
// workers leave this unset.
const loopbackPorts = (process.env.POCKETCODER_WORKER_LOOPBACK_PORTS ?? "").split(",").filter(Boolean).map(Number);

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
        const runtime = await starting;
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
    await (await runtimes.get(c.actorId))?.stop("closed");
  },
  onSleep: async (c) => {
    await (await runtimes.get(c.actorId))?.stop("closed");
  },
  actions: {
    installed: () => installedWorker(),
  },
});
