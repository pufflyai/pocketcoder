import type { WorkspaceState } from "@pstdio/pocketcoder-contracts";
import type { ProviderRef } from "../index";
import type { WorkspaceRow } from "../types";

import type { SchedulerContext } from "./scheduler-base";
import type { SchedulerLifecycle } from "./scheduler-lifecycle";

export class SchedulerSweep {
  constructor(
    private readonly context: SchedulerContext,
    private readonly lifecycle: SchedulerLifecycle,
  ) {}
  async sweep(): Promise<void> {
    const now = this.context.now();
    let rows: WorkspaceRow[];
    try {
      await this.context.deps.store.managed.capacity.reconcile(now);
      rows = await this.context.deps.store.listNonterminal();
    } catch (err) {
      this.context.report("sweep.list", err);
      return;
    }
    for (const row of rows) {
      try {
        await this.sweepRow(row, now);
        // Retain provider identity while nodes still exist. Lifecycle deadlines
        // run first so an observation outage cannot prevent cancellation.
        const current = row.runtimeRegistration ? await this.context.deps.store.getWorkspace(row.id) : row;
        if (current?.providerRef) await this.observeProvider(current, now);
      } catch (err) {
        this.context.report(`sweep.${row.id}`, err);
      }
    }
  }

  private async observeProvider(row: WorkspaceRow, now: Date) {
    const driver = this.context.deps.driver;
    const observed = await (driver.inspectState?.(row.providerRef as ProviderRef) ??
      driver.inspect(row.providerRef as ProviderRef));
    // A refused launch never registers, so waiting for the start timeout only delays the failure.
    if (row.state === "provisioning" && observed.refused) {
      await this.lifecycle.fail(row, "launch_refused", now);
      return;
    }
    if (row.state === "paused" && !observed.exists) {
      await this.lifecycle.beginTermination(row, "failed", "provider_lost", now);
      return;
    }
    const runtime = row.runtimeRegistration;
    if (!runtime || !["provisioning", "connected", "ready"].includes(row.state)) return;
    if (observed.exists && observed.running && observed.containerIdentity === runtime.containerIdentity) return;
    await this.context.deps.store.endWorkspaceRuntime(row.id, runtime.incarnationId, now);
    // The guarded transition preserves cancellation or expiry already owned by another finalizer.
    await this.lifecycle.beginTermination(row, "failed", "provider_lost", now);
  }

  async sweepQueued(row: WorkspaceRow, now: Date): Promise<void> {
    const queueAge = now.getTime() - row.createdAt.getTime();
    if (queueAge > this.context.deps.limits.maxQueueAgeMs) {
      await this.context.deps.store.transition(row.id, {
        from: ["queued"],
        to: "expired",
        reason: "queue_timeout",
        at: now,
      });
      await this.context.deps.store.managed.capacity.releaseUnlaunched(row.id, now);
      return;
    }
    if (now >= row.deadlineAt) {
      await this.context.deps.store.transition(row.id, {
        from: ["queued"],
        to: "expired",
        reason: "deadline_expired",
        at: now,
      });
      await this.context.deps.store.managed.capacity.releaseUnlaunched(row.id, now);
    }
  }

  async sweepActive(row: WorkspaceRow, now: Date): Promise<void> {
    if (await this.sweepFinite(row, now)) return;
    if (now >= row.deadlineAt) {
      const preserve =
        row.templateSnapshot.spec.persistence.checkpoint.onDeadline === "preserve" &&
        (await this.lifecycle.requestPolicyPreserve(row, "deadline"));
      if (!preserve) {
        await this.lifecycle.beginTermination(row, "expired", "deadline_expired", now);
      }
      return;
    }
    await this.sweepIdle(row, now);
  }

  private async sweepIdleCompute(row: WorkspaceRow, now: Date) {
    const { driver, connections, store } = this.context.deps;
    if (now >= row.deadlineAt) {
      await this.lifecycle.beginTermination(row, "expired", "deadline_expired", now);
      return;
    }
    if (row.state === "paused") return;
    const ref = row.providerRef as ProviderRef;
    if (row.state === "pausing") {
      if (!(await driver.pause?.(ref))) {
        await this.lifecycle.beginTermination(row, "failed", "provider_lost", now);
        return;
      }
      connections.close(row.id);
      await store.transition(row.id, { from: ["pausing"], to: "paused", at: now });
      return;
    }
    if (!(await driver.resume?.(ref, row.deadlineAt))) {
      await this.lifecycle.beginTermination(row, "failed", "provider_lost", now);
      return;
    }
    if (!connections.isConnected(row.id)) {
      if (
        row.disconnectedAt &&
        now.getTime() - row.disconnectedAt.getTime() > this.context.timeoutMs(row, "disconnectGrace")
      )
        await this.lifecycle.beginTermination(row, "failed", "disconnect_timeout", now);
      return;
    }
    const observed = await (driver.inspectState?.(ref) ?? driver.inspect(ref));
    if (!observed.running || observed.containerIdentity !== row.runtimeRegistration?.containerIdentity) {
      await this.lifecycle.beginTermination(row, "failed", "provider_lost", now);
      return;
    }
    await store.transition(row.id, {
      from: ["resuming"],
      to: "ready",
      at: now,
      patch: { lastActivityAt: now, disconnectedAt: null },
    });
  }

  private async sweepFinite(row: WorkspaceRow, now: Date) {
    if (row.runtimeRegistration?.profile === "finite-process" && row.processExecution) {
      const record = row.processExecution;
      if (["terminal", "canceled", "lost"].includes(record.phase)) {
        const succeeded = row.finiteProcess?.phase === "exited" && row.finiteProcess.exitCode === 0 && !record.cancel;
        await this.lifecycle.beginTermination(
          row,
          succeeded ? "succeeded" : "failed",
          succeeded ? "child_exit_success" : "child_exit_failure",
          now,
        );
        return true;
      }
    }
    return false;
  }

  private async sweepIdle(row: WorkspaceRow, now: Date) {
    const { terminal, display } = row.templateSnapshot.spec;
    const e2bDevelopment =
      row.providerKind === "e2b" && row.runtimeRegistration?.profile === "service" && (terminal || display);
    const usesIdleTimeout = !row.runtimeRegistration || e2bDevelopment;
    const idle =
      usesIdleTimeout &&
      row.state === "ready" &&
      row.lastActivityAt !== null &&
      now.getTime() - row.lastActivityAt.getTime() > this.context.timeoutMs(row, "idle");
    if (idle) {
      const preserve =
        row.templateSnapshot.spec.persistence.checkpoint.onIdle === "preserve" &&
        (await this.lifecycle.requestPolicyPreserve(row, "idle"));
      if (!preserve) {
        await this.lifecycle.beginTermination(row, "expired", "idle_expired", now);
      }
      return;
    }
    const disconnectedTooLong =
      row.disconnectedAt !== null &&
      !this.context.deps.connections.isConnected(row.id) &&
      now.getTime() - row.disconnectedAt.getTime() > this.context.timeoutMs(row, "disconnectGrace");
    if (disconnectedTooLong) await this.lifecycle.fail(row, "disconnect_timeout", now);
  }

  async sweepTerminating(row: WorkspaceRow, now: Date): Promise<void> {
    // Enforce with the provider if the agent has not exited within a few
    // grace periods.
    const stuckMs = 4 * this.context.timeoutMs(row, "terminateGrace") + 5000;
    // Heartbeats and health updates change updatedAt even after termination starts.
    const history = await this.context.deps.store.listStateHistory(row.id);
    const termination = history.find((entry) => entry.toState === "terminating");
    if (!termination || now.getTime() - termination.occurredAt.getTime() <= stuckMs) return;
    if (this.lifecycle.finalizing(row.id) || !this.lifecycle.cleanupRetryDue(row.id, now)) return;
    const terminalState = (row.terminalIntent ?? "failed") as WorkspaceState;
    await this.lifecycle.finalize(row, terminalState, row.reasonCode, now);
  }

  async sweepPreserving(row: WorkspaceRow, now: Date): Promise<void> {
    const store = this.context.deps.store;
    const storage = await store.getWorkspaceStorage(row.id);
    if (storage?.state !== "retained" || !storage.retainedUntil || now < storage.retainedUntil) return;
    const operations = await store.listIncompleteOperations();
    if (operations.some((operation) => operation.kind === "preserve" && operation.workspaceId === row.id)) return;
    await this.lifecycle.beginTermination(row, "expired", "checkpoint_failed", now);
  }

  async sweepRow(row: WorkspaceRow, now: Date): Promise<void> {
    switch (row.state) {
      case "queued":
        await this.sweepQueued(row, now);
        return;
      case "provisioning":
        if (row.registrationExpiresAt && now >= row.registrationExpiresAt) {
          if (row.provisioningMode === "warm" && row.launchAttempts < this.context.deps.limits.maxLaunchAttempts) {
            if (row.providerRef) {
              await this.context.deps.driver.stop(row.providerRef as never, 1);
              await this.context.deps.driver.remove(row.providerRef as never);
            }
            await this.context.deps.store.transition(row.id, {
              from: ["provisioning"],
              to: "queued",
              at: now,
              patch: {
                providerKind: null,
                providerRef: null,
                provisioningMode: null,
                registrationDigest: null,
                registrationExpiresAt: null,
              },
            });
          } else {
            await this.lifecycle.fail(row, "registration_timeout", now);
          }
        }
        return;
      case "connected":
      case "ready":
        await this.sweepActive(row, now);
        return;
      case "pausing":
      case "paused":
      case "resuming":
        await this.sweepIdleCompute(row, now);
        return;
      case "terminating":
        await this.sweepTerminating(row, now);
        return;
      case "preserving":
        await this.sweepPreserving(row, now);
        return;
    }
  }
}
