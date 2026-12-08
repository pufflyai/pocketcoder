import {
  type DiscoveredProvider,
  type InputProjectionRef,
  ProviderNotSubmittedError,
  type ProviderRef,
  type ProviderState,
  type WorkspaceDriver,
  type WorkspaceLaunch,
} from "@pstdio/pocketcoder-runtime-core";
import { AuthenticationError, NotFoundError, Sandbox, SandboxError } from "e2b";
import type { DockerInputProjectionOptions } from "../docker/docker-inputs";
import { DockerWorkloads } from "../docker/docker-workloads";
import type { EgressDriverOptions } from "../egress/egress";
import { containerTools } from "../workloads/container-tools";
import { workloadReference } from "../workloads/workload-reference";
import { sandboxCommand, vmShell } from "./command";
import { stopJob } from "./engine";
import { E2bInputs } from "./inputs";
import { collectOutputs, type E2bOutput, e2bOutputs, markOutputsPending } from "./outputs";
import { selectE2bBuild, verifyE2bBuild } from "./recipe-pin";
import { e2bTemplate, e2bTemplateBuild } from "./template-recipe";
import { checkLaunch, launchWorkload, WORKLOAD, workspaceNetwork } from "./workload";

// The controller alone talks to the private self-hosted E2B API and sandbox proxy.
export interface E2bDriverOptions extends EgressDriverOptions {
  apiKey: string;
  apiUrl: string;
  sandboxUrl: string;
  namespace: string;
  inputs: DockerInputProjectionOptions;
}

const SCOPE = "pocketcoder-installation";
// These replies mean E2B created nothing. Timeouts, conflicts, rate limits and server errors stay uncertain.
const REFUSED = /^(400|403|404|422): /;
const WORKSPACE = "pocketcoder-workspace-id";
const DIGEST = "pocketcoder-template-digest";
const BUILD = "pocketcoder-template-build";

export class E2bDriver implements WorkspaceDriver {
  readonly kind = "e2b";
  private readonly inputs: E2bInputs;
  private readonly stops = new Map<string, Promise<void>>();
  private readonly computeChanges = new Map<string, Promise<boolean>>();

  constructor(private readonly options: E2bDriverOptions) {
    this.inputs = new E2bInputs(options.inputs);
  }

  private connection() {
    const { apiKey, apiUrl, sandboxUrl } = this.options;
    return { apiKey, apiUrl, sandboxUrl, requestTimeoutMs: 15_000 };
  }

  async create(launch: WorkspaceLaunch) {
    const { workspace } = launch;
    const timeoutMs = workspace.deadlineAt.getTime() - Date.now();
    const outputs = e2bOutputs(launch);
    let template: Awaited<ReturnType<E2bDriver["builtTemplate"]>>;
    try {
      checkLaunch(launch);
      if (timeoutMs <= 0) throw new Error("Workspace deadline has passed.");
      template = await this.builtTemplate(launch);
      await markOutputsPending(outputs);
    } catch (error) {
      throw new ProviderNotSubmittedError(error);
    }
    // E2B kills the VM at its timeout. A VM with job outputs lives through the finalization
    // window, so the controller can stop the job and copy the outputs first.
    const limits = workspace.templateSnapshot.manifest?.spec.limits;
    const finalizationMs = outputs.length && limits ? limits.finalizationSeconds * 1000 : 0;
    const sandbox = await Sandbox.create(template.selector, {
      ...this.connection(),
      idempotencyKey: `${this.options.namespace}-${workspace.id}-${workspace.launchAttempts}`,
      lifecycle: { onTimeout: "kill" },
      network: workspaceNetwork(launch),
      timeoutMs: timeoutMs + finalizationMs,
      metadata: {
        [SCOPE]: this.options.namespace,
        [WORKSPACE]: workspace.id,
        [DIGEST]: workspace.templateDigest,
        [BUILD]: template.buildId,
      },
    }).catch((error) => {
      if (error instanceof AuthenticationError || (error instanceof SandboxError && REFUSED.test(error.message)))
        throw new ProviderNotSubmittedError(error);
      throw error;
    });
    try {
      if (template.buildTag) await verifyE2bBuild(sandbox, template.buildTag);
      const container = await launchWorkload(sandbox, sandboxCommand(sandbox), launch, {
        ...this.options,
        egressImage: template.egressImage,
      });
      return {
        kind: this.kind,
        id: sandbox.sandboxId,
        ...workloadReference(workspace),
        container,
        inputProjectionId: workspace.id,
        outputs,
        ...(workspace.templateSnapshot.manifest?.spec.containerEngine ? { engine: true } : {}),
        artifact: { kind: "e2b-template", id: template.templateId, build: template.buildId },
      };
    } catch (error) {
      // Reconciliation can find the VM using metadata if the kill reply is lost.
      await sandbox.kill().catch(() => {});
      throw error;
    }
  }

  async createWarm(): Promise<ProviderRef> {
    throw new ProviderNotSubmittedError(new Error("E2B launches a fresh sandbox for each workspace."));
  }

  async listWarm() {
    return [];
  }

  async list() {
    const pager = Sandbox.list({ ...this.connection(), query: { metadata: { [SCOPE]: this.options.namespace } } });
    const items: DiscoveredProvider[] = [];
    while (pager.hasNext) {
      for (const vm of await pager.nextItems()) {
        const workspaceId = vm.metadata[WORKSPACE];
        const templateDigest = vm.metadata[DIGEST];
        if (vm.metadata[SCOPE] === this.options.namespace && workspaceId && templateDigest) {
          items.push({ workspaceId, templateDigest, ref: { kind: this.kind, id: vm.sandboxId, workspaceId } });
        }
      }
    }
    return items;
  }

  async uncommittedProvider(
    workspace: Pick<WorkspaceLaunch["workspace"], "id" | "templateDigest" | "registrationExpiresAt">,
    now: Date,
  ) {
    const matches = (await this.list()).filter(({ workspaceId }) => workspaceId === workspace.id);
    if (matches.length > 1 || matches.some(({ templateDigest }) => templateDigest !== workspace.templateDigest))
      throw new Error("E2B launch ownership does not match the workspace.");
    const [match] = matches;
    if (match) return match.ref;
    if (workspace.registrationExpiresAt && workspace.registrationExpiresAt > now)
      throw new Error("E2B launch may still be in flight.");
    return null;
  }

  async inspectState(ref: ProviderRef): Promise<ProviderState> {
    const vm = await this.info(ref);
    if (!vm) return { exists: false, running: false, exitCode: null };
    if (vm.state === "paused") return { exists: true, running: false, exitCode: null };
    const sandbox = await this.connect(ref);
    return this.inspectWorkload(sandbox, ref);
  }

  async inspect(ref: ProviderRef): Promise<ProviderState> {
    const vm = await this.info(ref);
    if (!vm) return { exists: false, running: false, exitCode: null };
    if (vm.state === "paused") return { exists: true, running: false, exitCode: null };
    const sandbox = await this.connect(ref);
    const state = await this.inspectWorkload(sandbox, ref);
    if (!state.running || typeof ref.container !== "string" || !ref.workloadTemplate) return state;
    const run = sandboxCommand(sandbox);
    const storage = await this.inputs.inspect(run, ref, ref.container);
    const workload = await new DockerWorkloads(
      "docker",
      (args) => run(["docker", ...args]),
      async (image) => image,
    ).inspect({ ...ref, id: ref.container }, state, storage);
    return { ...state, inputStorage: storage, workload };
  }

  async publishInputs(ref: ProviderRef, input: InputProjectionRef) {
    const sandbox = await this.connect(ref);
    const run = sandboxCommand(sandbox);
    if (typeof ref.container !== "string") throw new Error("E2B workload identity is missing.");
    const state = await this.inspectWorkload(sandbox, ref);
    if (!state.running || !state.containerIdentity) throw new Error("E2B workload is no longer running.");
    await this.inputs.inspect(run, ref, ref.container);
    return this.inputs.publish(sandbox, run, ref, state.containerIdentity, input);
  }

  async releaseInputProjection(ref: ProviderRef, manifestId: string) {
    const vm = await this.info(ref);
    if (!vm) return;
    if (vm.state !== "running") throw new Error("E2B sandbox is paused.");
    await this.inputs.release(sandboxCommand(await this.connect(ref)), ref, manifestId);
  }

  pause(ref: ProviderRef) {
    return this.changeCompute(
      ref,
      async () => {
        if (await Sandbox.pause(ref.id, { ...this.connection(), mode: "full" })) return true;
        const observed = await this.info(ref);
        if (!observed || observed.state === "paused") return Boolean(observed);
        throw new Error("E2B has not confirmed the pause yet.");
      },
      "running",
    );
  }

  resume(ref: ProviderRef, deadlineAt: Date) {
    return this.changeCompute(
      ref,
      async () => {
        const timeoutMs = deadlineAt.getTime() - Date.now();
        if (timeoutMs <= 0) return false;
        await Sandbox.connect(ref.id, { ...this.connection(), timeoutMs });
        return true;
      },
      "paused",
    );
  }

  private changeCompute(ref: ProviderRef, change: () => Promise<boolean>, from: "running" | "paused") {
    if (this.stops.has(ref.id)) return Promise.resolve(false);
    const active = this.computeChanges.get(ref.id);
    if (active) return active;
    const operation = (async () => {
      const vm = await this.info(ref);
      if (!vm) return false;
      return vm.state === from ? change() : true;
    })()
      .catch((error) => {
        if (error instanceof NotFoundError) return false;
        throw error;
      })
      .finally(() => this.computeChanges.delete(ref.id));
    this.computeChanges.set(ref.id, operation);
    return operation;
  }

  // The scheduler finalizes a slow termination again while the first stop may still copy
  // outputs. A second stop joins the first, which ends with the VM removed.
  stop(ref: ProviderRef, graceSeconds: number) {
    let stop = this.stops.get(ref.id);
    if (!stop) {
      stop = this.stopOnce(ref, graceSeconds).finally(() => this.stops.delete(ref.id));
      this.stops.set(ref.id, stop);
    }
    return stop;
  }

  private async stopOnce(ref: ProviderRef, graceSeconds: number) {
    await this.computeChanges.get(ref.id)?.catch(() => {});
    if (!(await this.info(ref))) return;
    const outputs = (ref.outputs ?? []) as E2bOutput[];
    if (outputs.length) await this.collectOutputs(ref, outputs, graceSeconds);
    await Sandbox.kill(ref.id, this.connection());
  }

  // Stops the job and its engine first, so the copy sees the final files and nothing changes them.
  private async collectOutputs(ref: ProviderRef, outputs: E2bOutput[], graceSeconds: number) {
    const sandbox = await this.connect(ref);
    const run = sandboxCommand(sandbox);
    const container = typeof ref.container === "string" ? ref.container : WORKLOAD;
    await stopJob(run, { container, engine: ref.engine === true }, graceSeconds);
    const read = (path: string) => sandbox.files.read(path, { format: "bytes", user: "root" });
    await collectOutputs({ run, read }, outputs);
  }

  // Runs in the workload container through this controller's own connection to the VM.
  async workspaceTools(ref: ProviderRef) {
    const container = typeof ref.container === "string" ? ref.container : WORKLOAD;
    return containerTools(vmShell(await this.connect(ref)), container);
  }

  async remove(ref: ProviderRef) {
    await this.stop(ref, 0);
  }

  async purgeInput(workspaceId: string) {
    await this.inputs.purge(workspaceId);
  }

  private async builtTemplate({ workspace }: WorkspaceLaunch) {
    const spec = workspace.templateSnapshot.spec;
    const provider = spec.recipe?.provider;
    if (provider?.kind === "rivet") throw new Error("This Git recipe requires Rivet.");
    if (provider) {
      const { id: templateId, build: buildId } = provider.artifact;
      const selector = await selectE2bBuild(provider, this.connection());
      return { selector, templateId, buildId, buildTag: provider.build_tag, egressImage: provider.egress_image };
    }
    const egressImage = this.options.egressImage;
    const { alias } = e2bTemplate(workspace.templateSnapshot, egressImage);
    const build = await e2bTemplateBuild(alias, this.connection());
    if (!build)
      throw new Error(
        `E2B template ${alias} is not built. Run \`bun run --cwd packages/drivers template:e2b <template.json>\` first.`,
      );
    // Use the build ID to create the sandbox because the default tag can move after this lookup.
    return { selector: `${build.templateId}:${build.buildId}`, ...build, egressImage, buildTag: undefined };
  }

  private async info(ref: ProviderRef) {
    if (ref.kind !== this.kind) throw new Error("Expected an E2B workspace reference.");
    try {
      const vm = await Sandbox.getInfo(ref.id, this.connection());
      if (vm.metadata[SCOPE] !== this.options.namespace || vm.metadata[WORKSPACE] !== ref.workspaceId)
        throw new Error("E2B sandbox belongs to another workspace.");
      return vm;
    } catch (error) {
      if (error instanceof NotFoundError) return;
      throw error;
    }
  }

  private connect(ref: ProviderRef) {
    // The driver never asks E2B to extend the workspace deadline.
    return Sandbox.connect(ref.id, { ...this.connection(), timeoutMs: 1 });
  }

  private async inspectWorkload(sandbox: Sandbox, ref: ProviderRef): Promise<ProviderState> {
    try {
      const output = await sandboxCommand(sandbox)([
        "docker",
        "inspect",
        "--format",
        "{{.State.Running}} {{.State.ExitCode}} {{.Id}} {{.State.StartedAt}}",
        typeof ref.container === "string" ? ref.container : WORKLOAD,
      ]);
      const [running, code, container, start] = output.split(" ");
      return {
        exists: true,
        running: running === "true",
        exitCode: running === "true" ? null : Number(code),
        containerIdentity: `${sandbox.sandboxId}:${container}@${start}`,
      };
    } catch (error) {
      if (error instanceof Error && /No such (object|container):/i.test(error.message))
        return { exists: true, running: false, exitCode: null };
      throw error;
    }
  }
}
