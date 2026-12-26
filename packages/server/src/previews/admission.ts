import { ApiError } from "@pstdio/pocketcoder-contracts";
import { MAX_INFLIGHT_RELAY } from "../control-channel/buffered-relay";

export class ViewAdmission {
  private readonly frames = new Map<string, { count: number; waiting: Set<() => void> }>();

  // A browser fans out imports, fonts and styles concurrently. Keep half the relay for the parent app.
  async reserveFrame(workspace: string, name: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const queue = this.frames.get(workspace) ?? { count: 0, waiting: new Set<() => void>() };
    this.frames.set(workspace, queue);
    if (queue.count < MAX_INFLIGHT_RELAY / 2) queue.count++;
    else await this.waitForFrame(queue.waiting, signal);

    let released = false;
    const advance = () => {
      if (released) return;
      released = true;
      const next = queue.waiting.values().next().value;
      if (next) return next();
      if (--queue.count === 0) this.frames.delete(workspace);
    };
    try {
      signal.throwIfAborted();
      const release = this.reserve(workspace, name);
      return () => {
        release();
        advance();
      };
    } catch (error) {
      advance();
      throw error;
    }
  }

  private waitForFrame(waiting: Set<() => void>, signal: AbortSignal) {
    if (waiting.size >= 256) throw new ApiError("operation.conflict", "Preview frame queue full.");
    const pending = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    return new Promise<void>((resolve, reject) => {
      const abort = () => {
        waiting.delete(entry);
        reject(new ApiError("operation.conflict", "Preview frame wait ended."));
      };
      const entry = () => {
        pending.removeEventListener("abort", abort);
        waiting.delete(entry);
        resolve();
      };
      waiting.add(entry);
      pending.addEventListener("abort", abort, { once: true });
    });
  }

  private readonly active = new Set<{ workspace: string; name: string }>();

  reserve(workspace: string, name: string) {
    const entries = [...this.active];
    if (
      this.active.size >= 128 ||
      entries.filter((entry) => entry.workspace === workspace).length >= 64 ||
      entries.filter((entry) => entry.workspace === workspace && entry.name === name).length >= 32
    ) {
      throw new ApiError("operation.conflict", "View stream limit reached.");
    }
    const entry = { workspace, name };
    this.active.add(entry);
    return () => {
      this.active.delete(entry);
    };
  }
}
