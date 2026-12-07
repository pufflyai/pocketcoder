import { agentSandboxSpec, timeoutMs, WorkloadTemplateSnapshotSchema } from "@pstdio/pocketcoder-contracts";
import {
  type DiscoveredProvider,
  ProviderNotSubmittedError,
  type ProviderRef,
  type ProviderState,
  type WorkspaceDriver,
  type WorkspaceLaunch,
  type WorkspaceRow,
} from "@pstdio/pocketcoder-runtime-core";
import { workloadReference } from "../workloads/workload-reference";
import { type EngineActor, EngineError, engineApi, type RivetEngineOptions } from "./engine-api";
import { requireRivetTemplate } from "./rivet-template";
import { installedWorkload } from "./rivet-workload";

export type RivetDriverOptions = RivetEngineOptions;

// The worker registers this actor. Each workspace is one actor, keyed by workspace ID and template digest.
export const WORKSPACE_ACTOR = "workspace";
// These replies mean the Engine created nothing. Timeouts and server errors stay uncertain.
const REFUSED = new Set([400, 401, 403, 404, 422]);
const STOP_MS = 30_000;

// A lightweight workspace has no host storage, mounted secrets, source checkout or restore yet.
function checkLaunch({ workspace, mounts, secrets, input }: WorkspaceLaunch) {
  const { manifest, spec } = workspace.templateSnapshot;
  if (spec.recipe?.provider.kind === "e2b") throw new Error("This Git recipe requires E2B.");
  if (workspace.sourceDescriptor || input.restore)
    throw new Error("Rivet requires a service template with fresh workspace storage.");
  if (mounts.length || secrets.length) throw new Error("Rivet workspaces cannot use mounts or mounted secrets.");
  if (workspace.deadlineAt <= new Date()) throw new Error("Workspace deadline has passed.");
  const serviceTemplate = requireRivetTemplate(manifest, spec);
  if (Object.keys(serviceTemplate.spec.services).length !== 1) throw new Error("Rivet requires one session service.");
  return serviceTemplate;
}

// Workspace IDs and digests never contain "/", so the key needs no escaping.
function ownerOf(actor: EngineActor) {
  const [workspaceId, templateDigest, ...rest] = (actor.key ?? "").split("/");
  return workspaceId && templateDigest && !rest.length ? { workspaceId, templateDigest } : null;
}

export class RivetDriver implements WorkspaceDriver {
  readonly kind = "rivet";
  // The actor serves only managed turns: it publishes no inputs and relays no previews, terminal or display.
  readonly unsupportedOperations = ["attachments", "previews", "terminals", "displays"] as const;
  private readonly engine: ReturnType<typeof engineApi>;

  constructor(options: RivetDriverOptions) {
    this.engine = engineApi(options);
  }

  async create(launch: WorkspaceLaunch) {
    const { workspace, input } = launch;
    let manifest: ReturnType<typeof checkLaunch>;
    try {
      manifest = checkLaunch(launch);
    } catch (error) {
      throw new ProviderNotSubmittedError(error);
    }
    // The actor dials the controller with the one-use registration secret in its input. The sandbox
    // spec carries no secrets: credential slots arrive later as expiring leases.
    const actor = await this.engine
      .create(WORKSPACE_ACTOR, [workspace.id, workspace.templateDigest], {
        launch: input,
        ceilingAt: workspace.lifetime?.ceilingAt ?? workspace.deadlineAt.toISOString(),
        sandbox: agentSandboxSpec(manifest),
      })
      .catch((error) => {
        if (error instanceof EngineError && REFUSED.has(error.status)) throw new ProviderNotSubmittedError(error);
        throw error;
      });
    await this.waitRunning(actor.actor_id, timeoutMs(workspace.templateSnapshot, "start"));
    const artifact = workspace.templateSnapshot.spec.recipe?.provider.artifact;
    return {
      kind: this.kind,
      id: actor.actor_id,
      ...workloadReference(workspace),
      workspaceId: workspace.id,
      ...(artifact ? { artifact } : {}),
    };
  }

  async createWarm(): Promise<ProviderRef> {
    throw new ProviderNotSubmittedError(new Error("Rivet starts a fresh actor for each workspace."));
  }

  async listWarm() {
    return [];
  }

  async list() {
    const items: DiscoveredProvider[] = [];
    for (const actor of await this.engine.list(WORKSPACE_ACTOR)) {
      const owner = ownerOf(actor);
      if (owner && !actor.destroy_ts)
        items.push({ ...owner, ref: { kind: this.kind, id: actor.actor_id, workspaceId: owner.workspaceId } });
    }
    return items;
  }

  async uncommittedProvider(
    workspace: Pick<WorkspaceRow, "id" | "templateDigest" | "registrationExpiresAt">,
    now: Date,
  ) {
    const live = (await this.engine.byKey(WORKSPACE_ACTOR, [workspace.id, workspace.templateDigest])).filter(
      (actor) => !actor.destroy_ts,
    );
    if (live.length > 1) throw new Error("Rivet has more than one actor for the workspace.");
    const [actor] = live;
    if (actor) return { kind: this.kind, id: actor.actor_id, workspaceId: workspace.id };
    if (workspace.registrationExpiresAt && workspace.registrationExpiresAt > now)
      throw new Error("Rivet launch may still be in flight.");
    return null;
  }

  async inspectState(ref: ProviderRef): Promise<ProviderState> {
    const actor = await this.actor(ref);
    if (!actor) return { exists: false, running: false, exitCode: null };
    const running = Boolean(actor.connectable_ts && !actor.sleep_ts);
    // An actor that starts again becomes connectable at a new time, so its identity changes with each run.
    const containerIdentity = `${actor.actor_id}@${actor.connectable_ts ?? 0}`;
    return { exists: true, running, exitCode: null, containerIdentity };
  }

  async inspect(ref: ProviderRef): Promise<ProviderState> {
    const state = await this.inspectState(ref);
    if (!state.running || !state.containerIdentity || !ref.workloadTemplate) return state;
    const snapshot = WorkloadTemplateSnapshotSchema.parse(ref.workloadTemplate);
    const evidence = await this.engine.action(ref.id, "installed");
    return { ...state, workload: installedWorkload(ref, state.containerIdentity, snapshot, evidence) };
  }

  async stop(ref: ProviderRef) {
    if (!(await this.actor(ref))) return;
    await this.engine.destroy(ref.id);
    // A running actor first ends its workspace. Wait, so a stopped workspace is really gone.
    const deadline = Date.now() + STOP_MS;
    while (await this.actor(ref)) {
      if (Date.now() > deadline) throw new Error("Rivet actor did not stop in time.");
      await Bun.sleep(250);
    }
  }

  async remove(ref: ProviderRef) {
    await this.stop(ref);
  }

  // Inputs live in the actor, which is gone once the workspace stops.
  async purgeInput() {}

  // Admission inspects the actor right after create, so wait until it runs. The gateway also wakes an
  // actor created before a worker connected. A timeout leaves the create uncertain, not refused.
  private async waitRunning(actorId: string, limitMs: number) {
    const deadline = Date.now() + limitMs;
    await this.engine.action(actorId, "installed", limitMs);
    // The actor record can trail the gateway reply by a moment.
    while (!(await this.engine.get(actorId))?.connectable_ts) {
      if (Date.now() > deadline) throw new Error("Rivet actor did not start in time.");
      await Bun.sleep(100);
    }
  }

  // Returns the workspace's live actor, refusing one that belongs to another workspace.
  private async actor(ref: ProviderRef) {
    if (ref.kind !== this.kind) throw new Error("Expected a Rivet workspace reference.");
    const actor = await this.engine.get(ref.id);
    if (!actor || actor.destroy_ts) return;
    if (actor.name !== WORKSPACE_ACTOR || ownerOf(actor)?.workspaceId !== ref.workspaceId)
      throw new Error("Rivet actor belongs to another workspace.");
    return actor;
  }
}
