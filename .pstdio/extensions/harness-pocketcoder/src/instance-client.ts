import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { PocketCoderClient } from "@pstdio/pocketcoder-sdk";
import { runCli } from "./local-cli";
import { createOwnerKeys, type OwnerKey } from "./owner-keys";

export interface Instance {
  id: string;
  binary: string;
  url: string;
  state: "running" | "stopped";
}

export class PocketCoderHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(`PocketCoder HTTP ${status}: ${code}: ${message}`);
  }
}

export const instancesFor = (projectId: string) =>
  createInstances(join(homedir(), ".local", "share", "pocketcoder-pstdio", projectId));

export function createInstances(root: string) {
  const directory = (id: string) => {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("Invalid PocketCoder instance ID.");
    return join(root, id);
  };
  const read = async <T>(id: string, file: string) =>
    JSON.parse(await readFile(join(directory(id), file), "utf8")) as T;
  const cli = async (instance: Instance, args: string[]) => {
    const dir = directory(instance.id);
    return runCli(
      instance.binary,
      dir,
      {
        POCKETCODER_DIR: join(dir, "data"),
        POCKETCODER_STATE_DIR: join(dir, "state"),
        POCKETCODER_HTTP: new URL(instance.url).host,
      },
      args,
    );
  };
  const keys = createOwnerKeys({
    async read(id) {
      try {
        return await read<OwnerKey>(id, "harness.json");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return read<OwnerKey>(id, "owner.json");
      }
    },
    async write(id, key) {
      const file = join(directory(id), "harness.json");
      const temporary = `${file}.${randomUUID()}.tmp`;
      await writeFile(temporary, JSON.stringify(key), { mode: 0o600 });
      await rename(temporary, file);
    },
    async get(id) {
      const instance = await read<Instance>(id, "instance.json");
      const status = await cli(instance, ["server", "status", "--json"]);
      return { ...instance, state: status.exitCode === 0 ? ("running" as const) : ("stopped" as const) };
    },
    async create(instance, expiresAt) {
      const owner = await read<OwnerKey & { principalId: string }>(instance.id, "owner.json");
      if (!owner.principalId) throw new Error("Open this machine from the PocketCoder Lab to renew access.");
      const result = await cli(instance, ["superuser", "create", "--automation", "--expires", expiresAt, "--json"]);
      if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "Could not renew the PocketCoder key.");
      const bootstrap = JSON.parse(result.stdout) as { token: string; key: { id: string; principal_id: string } };
      const client = new PocketCoderClient({ baseUrl: instance.url, apiKey: bootstrap.token });
      try {
        const key = await client.keys.issue(owner.principalId, {
          request_id: randomUUID(),
          scopes: [
            "workspaces:read",
            "services:relay",
            "conversations:read",
            "conversations:write",
            "attachments:write",
          ],
          templates: ["*"],
          expires_at: expiresAt,
        });
        if (!key.token || !key.key.expires_at) throw new Error("The new harness key was not returned.");
        return { token: key.token, key: { expires_at: key.key.expires_at } };
      } finally {
        await client.keys.revoke(bootstrap.key.principal_id, bootstrap.key.id);
      }
    },
  });
  return {
    async sessionTarget(sessionId: string) {
      directory(sessionId);
      return JSON.parse(await readFile(join(root, `${sessionId}.json`), "utf8")) as {
        instanceId: string;
        machineId: string;
        conversationId?: string;
      };
    },
    async request<T>(id: string, path: string, options: RequestInit = {}) {
      const instance = await read<Instance>(id, "instance.json");
      const token = await keys.token(id);
      const response = await fetch(`${instance.url}${path}`, {
        ...options,
        headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...options.headers },
        signal: options.signal ?? AbortSignal.timeout(35_000),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
          error?: { code?: string; message?: string };
        } | null;
        throw new PocketCoderHttpError(
          response.status,
          body?.error?.code ?? "http_error",
          body?.error?.message ?? response.statusText,
        );
      }
      return response.json() as Promise<T>;
    },
  };
}
