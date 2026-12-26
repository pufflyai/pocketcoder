import { ApiError } from "@pstdio/pocketcoder-contracts";
import { MAX_INFLIGHT_RELAY } from "../control-channel/buffered-relay";

export class ViewAdmission {
  private readonly frames = new Map<string, number>();
  private readonly waiting = new Set<{ workspace: string; resume: () => void }>();

  // A browser fans out imports, fonts and styles concurrently. Keep half the relay for the parent app.
  async reserveFrame(workspace: string, name: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const count = this.frames.get(workspace) ?? 0;
    if (count < MAX_INFLIGHT_RELAY / 2) this.frames.set(workspace, count + 1);
    else await this.waitForFrame(workspace, signal);

    let released = false;
    const advance = () => {
      if (released) return;
      released = true;
      const next = [...this.waiting].find((item) => item.workspace === workspace);
      if (next) return next.resume();
      const remaining = (this.frames.get(workspace) ?? 1) - 1;
      if (remaining) this.frames.set(workspace, remaining);
      else this.frames.delete(workspace);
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

  private waitForFrame(workspace: string, signal: AbortSignal) {
    if (this.waiting.size >= 256) throw new ApiError("operation.conflict", "Preview frame queue full.");
    const pending = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    return new Promise<void>((resolve, reject) => {
      const abort = () => {
        this.waiting.delete(entry);
        reject(new ApiError("operation.conflict", "Preview frame wait ended."));
      };
      const entry = {
        workspace,
        resume: () => {
          pending.removeEventListener("abort", abort);
          this.waiting.delete(entry);
          resolve();
        },
      };
      this.waiting.add(entry);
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
