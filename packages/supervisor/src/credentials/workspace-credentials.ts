import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { AgentFrame, ServerFrame, WorkspaceCredential } from "@pstdio/pocketcoder-contracts";
import { openLeaseDirectory } from "./lease-directory";

type CredentialMessage = Pick<
  Extract<
    AgentFrame,
    { type: "credential_renew" | "credential_installed" | "credential_install_ack" | "credential_remove_ack" }
  >,
  "type" | "payload"
>;
type Renewed = Extract<ServerFrame, { type: "credential_renewed" }>["payload"];
type Confirmation = Extract<AgentFrame, { type: "credential_installed" }>["payload"];
type Installed = { value: WorkspaceCredential; renewAt: number; requestId: string | null; retryAt: number };

export class WorkspaceCredentials {
  private readonly files = new Map<string, Installed>();
  private readonly directories = new Map<string, ReturnType<typeof openLeaseDirectory>>();
  private readonly confirmations = new Map<string, Confirmation>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pending = Promise.resolve();
  private stopped = false;
  private quiescing = false;
  private setupMemoryExpiry: number | null = null;

  constructor(
    private readonly callbacks: {
      send(message: CredentialMessage): boolean;
      expired(): void;
      addSecret(credential: string): void;
    },
  ) {}

  get setupExpiresAt() {
    const expiry = [...this.files.values()]
      .filter(({ value }) => value.purpose === "setup-issuer")
      .map(({ value }) => Date.parse(value.expires_at));
    return expiry.length ? new Date(Math.min(...expiry)).toISOString() : null;
  }

  install(values: WorkspaceCredential[], options: { reconcileSessions?: boolean } = {}) {
    return this.serialize(async () => {
      if (options.reconcileSessions) {
        const current = new Set(values.map((value) => value.path));
        for (const [path, { value }] of this.files) if (value.session_id && !current.has(path)) this.forget(path);
      }
      for (const value of values) {
        const previous = this.files.get(value.path)?.value;
        await this.write(value);
        if (previous && previous.purpose === "runtime-issuer" && previous.lease_id !== value.lease_id) {
          this.confirmations.set(previous.lease_id, { previous_lease_id: previous.lease_id, lease_id: value.lease_id });
        }
      }
      this.schedule();
    });
  }

  renewed(payload: Renewed) {
    return this.serialize(async () => {
      const previous = [...this.files.values()].find(({ value }) => value.lease_id === payload.previous_lease_id);
      if (!previous || previous.requestId !== payload.request_id || previous.value.path !== payload.credential.path)
        return;
      await this.write(payload.credential);
      const confirmation = { previous_lease_id: payload.previous_lease_id, lease_id: payload.credential.lease_id };
      this.confirmations.set(payload.previous_lease_id, confirmation);
      this.callbacks.send({ type: "credential_installed", payload: confirmation });
      this.schedule();
    });
  }

  confirmed(payload: Confirmation) {
    if (this.confirmations.get(payload.previous_lease_id)?.lease_id === payload.lease_id) {
      this.confirmations.delete(payload.previous_lease_id);
    }
  }

  setQuiescing(value: boolean) {
    this.quiescing = value;
    this.schedule();
  }

  watchSetupExpiry(expiresAt: string) {
    this.setupMemoryExpiry = Date.parse(expiresAt);
    this.schedule();
  }

  // A session's leases from the controller; the acknowledgement lets it mark the session ready.
  async installSession(values: WorkspaceCredential[]) {
    await this.install(values);
    this.callbacks.send({ type: "credential_install_ack", payload: { lease_ids: values.map((v) => v.lease_id) } });
  }

  removeSession(sessionId: string) {
    return this.serialize(async () => {
      this.drop(sessionId);
      this.callbacks.send({ type: "credential_remove_ack", payload: { session_id: sessionId } });
      this.schedule();
    });
  }

  completeSetup() {
    return this.serialize(async () => {
      this.setupMemoryExpiry = null;
      for (const [path, { value }] of this.files) {
        if (value.purpose !== "setup-issuer") continue;
        this.directories.get(dirname(path))?.remove(basename(path));
        this.files.delete(path);
      }
      this.schedule();
    });
  }

  async stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.pending;
    for (const path of this.files.keys()) this.directories.get(dirname(path))?.remove(basename(path));
    for (const directory of this.directories.values()) directory.close();
    this.directories.clear();
    this.files.clear();
    this.confirmations.clear();
  }

  // Shared compute keeps running when one session ends or its lease expires; only its leases go.
  private drop(sessionId: string) {
    for (const [path, { value }] of [...this.files]) if (value.session_id === sessionId) this.forget(path);
  }

  // An expired session lease goes alone; the session's other leases stay and the controller replaces it.
  private dropExpiredSessions(now: number) {
    for (const [path, { value }] of [...this.files])
      if (value.session_id && Date.parse(value.expires_at) <= now) this.forget(path);
  }

  // Removes one lease file, and closes its folder once no lease of that folder is left.
  private forget(path: string) {
    const folder = dirname(path);
    const lease = this.files.get(path)?.value;
    this.directories.get(folder)?.remove(basename(path));
    this.files.delete(path);
    if (lease)
      for (const [previous, confirmation] of this.confirmations)
        if (previous === lease.lease_id || confirmation.lease_id === lease.lease_id)
          this.confirmations.delete(previous);
    if ([...this.files.keys()].some((other) => dirname(other) === folder)) return;
    this.directories.get(folder)?.close();
    this.directories.delete(folder);
  }

  private serialize(work: () => Promise<void>) {
    const next = this.pending.then(async () => {
      if (!this.stopped) await work();
    });
    this.pending = next.catch(() => {});
    return next;
  }

  private async write(value: WorkspaceCredential) {
    const now = Date.now();
    const expiresAt = Date.parse(value.expires_at);
    const bytes = [...this.files.values()]
      .filter((row) => row.value.path !== value.path)
      .reduce((total, row) => total + Buffer.byteLength(row.value.credential), Buffer.byteLength(value.credential));
    if (expiresAt <= now || bytes > 524_288) throw new Error("Workspace credential cannot be installed.");
    this.callbacks.addSecret(value.credential);
    const parent = dirname(value.path);
    let directory = this.directories.get(parent);
    if (!directory) {
      await mkdir(parent, { recursive: true, mode: 0o700 });
      directory = openLeaseDirectory(parent);
      this.directories.set(parent, directory);
    }
    directory.write(basename(value.path), value.credential);
    this.files.set(value.path, { value, renewAt: now + (expiresAt - now) / 2, requestId: null, retryAt: now });
  }

  private schedule() {
    if (this.timer) clearTimeout(this.timer);
    if (this.stopped || (!this.files.size && this.setupMemoryExpiry === null)) return;
    const now = Date.now();
    let next = now + 1000;
    if (this.setupMemoryExpiry !== null) {
      if (this.setupMemoryExpiry <= now) {
        this.callbacks.expired();
        return;
      }
      next = Math.min(next, this.setupMemoryExpiry);
    }
    this.dropExpiredSessions(now);
    for (const row of this.files.values()) {
      const expiry = Date.parse(row.value.expires_at);
      if (expiry <= now) {
        this.callbacks.expired();
        return;
      }
      next = Math.min(next, expiry);
      if (row.value.purpose === "setup-issuer" || this.quiescing) continue;
      if (now >= row.renewAt && now >= row.retryAt) {
        row.requestId ??= randomUUID();
        this.callbacks.send({
          type: "credential_renew",
          payload: { lease_id: row.value.lease_id, request_id: row.requestId },
        });
        row.retryAt = now + 1000;
      }
      next = Math.min(next, row.requestId ? row.retryAt : row.renewAt);
    }
    for (const confirmation of this.confirmations.values()) {
      this.callbacks.send({ type: "credential_installed", payload: confirmation });
    }
    this.timer = setTimeout(() => this.schedule(), Math.max(1, next - now));
  }
}
