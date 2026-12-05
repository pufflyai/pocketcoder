import { defineConnection, type ExtensionConnectionsApi, type JsonValue } from "@pstdio/sdk/extensions";

// The host keeps the controller URL and its expiring key. The key never reaches extension
// settings, the repository or a test workspace.
export const connection = defineConnection({
  id: "pocketcoder",
  label: "PocketCoder remote tests",
  transport: "http",
  auth: { type: "bearer" },
  allowedMethods: ["GET", "POST"],
  allowedPathPrefixes: ["/v1/templates", "/v1/workspaces"],
  check: { method: "GET", path: "/v1/templates?limit=1" },
  // Artifacts are downloaded as raw bytes, which the host passes only through a stream.
  supportsStreaming: true,
});

export class PocketCoderError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(`PocketCoder HTTP ${status}: ${message}`);
  }
}

// The controller API as the run code uses it: JSON requests, plus raw bytes for artifacts.
export interface Api {
  json<T>(method: "GET" | "POST", path: string, body?: JsonValue, headers?: Record<string, string>): Promise<T>;
  bytes(path: string): Promise<Uint8Array>;
}

type Connections = Pick<ExtensionConnectionsApi, "request" | "stream">;

export function connectionApi(connections: Connections): Api {
  return {
    async json(method, path, body, headers) {
      const response = await connections.request(connection.id, { method, path, body, headers, timeoutMs: 60_000 });
      if (response.status < 200 || response.status >= 300) {
        const error = response.body as { error?: { message?: string; code?: string } } | null;
        throw new PocketCoderError(response.status, error?.error?.message ?? "Request failed.", error?.error?.code);
      }
      return response.body as never;
    },
    // Artifacts can be binary, so they come through the byte stream rather than JSON.
    async bytes(path) {
      const chunks: Uint8Array[] = [];
      for await (const event of connections.stream(connection.id, { method: "GET", path, timeoutMs: 300_000 })) {
        if (event.type === "response" && (event.status < 200 || event.status >= 300))
          throw new PocketCoderError(event.status, `Could not download ${path}.`);
        if (event.type === "data") chunks.push(event.data);
      }
      return Buffer.concat(chunks);
    },
  };
}
