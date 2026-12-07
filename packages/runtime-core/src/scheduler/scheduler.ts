export {
  type AdmissionLimits,
  type ConnectionHub,
  DEFAULT_LIMITS,
  decodeFailureLogTail,
  type SchedulerDeps,
  type SecretFactory,
} from "./scheduler-base";

import type { WorkspaceRow } from "../types";
import { SchedulerAdmission } from "./scheduler-admission";
import type { SchedulerDeps } from "./scheduler-base";
import { SchedulerContext } from "./scheduler-base";
import { SchedulerLifecycle } from "./scheduler-lifecycle";
import { SchedulerSweep } from "./scheduler-sweep";

export class Scheduler {
  constructor(deps: SchedulerDeps) {
    this.context = new SchedulerContext(deps);
    this.lifecycle = new SchedulerLifecycle(this.context);
    this.sweeper = new SchedulerSweep(this.context, this.lifecycle);
    this.admission = new SchedulerAdmission(this.context);
    this.beginTermination = this.lifecycle.beginTermination.bind(this.lifecycle);
    this.finalize = this.lifecycle.finalize.bind(this.lifecycle);
    this.fail = this.lifecycle.fail.bind(this.lifecycle);
    this.handleProcessExit = this.lifecycle.handleProcessExit.bind(this.lifecycle);
    this.sweep = this.sweeper.sweep.bind(this.sweeper);
    this.admit = this.admission.admit.bind(this.admission);
  }
  private readonly admission: SchedulerAdmission;

  private readonly sweeper: SchedulerSweep;

  private readonly lifecycle: SchedulerLifecycle;

  private readonly context: SchedulerContext;
  private tickRequested = false;

  tick(): Promise<void> {
    this.tickRequested = true;
    if (this.context.activeTick) return this.context.activeTick;
    this.context.activeTick = this.runPendingTicks().finally(() => {
      this.context.activeTick = null;
      // A request can arrive after the loop exits but before this promise settles.
      if (this.tickRequested) return this.tick();
    });
    return this.context.activeTick;
  }

  async drain(): Promise<void> {
    await this.context.activeTick;
    while (this.context.finalizers.size) await Promise.allSettled([...this.context.finalizers]);
  }

  async resumeIdle(row: WorkspaceRow) {
    const { store, limits, admissionFenced } = this.context.deps;
    if (!(await this.admission.authorized(row)) || admissionFenced?.()) return;
    await store.claimWorkspaceResume(row.id, limits, this.context.now());
  }

  private async runPendingTicks(): Promise<void> {
    while (this.tickRequested) {
      this.tickRequested = false;
      await this.runTick();
    }
  }

  private async runTick(): Promise<void> {
    await this.sweeper.sweep();
    await this.admission.admit();
  }

  readonly beginTermination: SchedulerLifecycle["beginTermination"];

  readonly finalize: SchedulerLifecycle["finalize"];

  readonly fail: SchedulerLifecycle["fail"];

  readonly handleProcessExit: SchedulerLifecycle["handleProcessExit"];

  readonly sweep: SchedulerSweep["sweep"];

  readonly admit: SchedulerAdmission["admit"];
}
