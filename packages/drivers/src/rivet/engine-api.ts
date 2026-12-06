// The few Rivet Engine REST calls the controller needs. The controller holds a client token
// scoped to one Rivet namespace; workspaces never see it.
import { encode } from "cbor-x";
import { z } from "zod";

export interface RivetEngineOptions {
  endpoint: string;
  namespace: string;
  pool: string;
  // Read on every call: the operator replaces the one-day token in its mounted file.
  token: () => string;
}

const ActorSchema = z.object({
  actor_id: z.string(),
  name: z.string(),
  key: z.string().nullable().optional(),
  connectable_ts: z.number().nullable().optional(),
  sleep_ts: z.number().nullable().optional(),
  destroy_ts: z.number().nullable().optional(),
});
export type EngineActor = z.infer<typeof ActorSchema>;
const ActorListSchema = z.object({
  actors: z.array(ActorSchema),
  pagination: z.object({ cursor: z.string().nullable().optional() }).optional(),
});

export class EngineError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(`Rivet Engine ${status}: ${message.slice(0, 300)}`);
    this.name = "EngineError";
  }
}

export function engineApi(options: RivetEngineOptions) {
  async function send(
    url: URL,
    method: string,
    body: unknown,
    timeoutMs: number,
    headers: Record<string, string> = {},
  ) {
    const response = await fetch(url, {
      method,
      headers: { authorization: `Bearer ${options.token()}`, "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new EngineError(response.status, await response.text());
    return response.json();
  }

  function call(method: string, path: string, query: Record<string, string> = {}, body?: unknown) {
    const url = new URL(path, options.endpoint);
    url.searchParams.set("namespace", options.namespace);
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    return send(url, method, body, 15_000);
  }

  return {
    // Actor input travels as base64 CBOR, the encoding RivetKit actors decode.
    async create(name: string, key: string[], input: unknown) {
      const created = await call(
        "POST",
        "/actors",
        {},
        {
          name,
          pool: options.pool,
          key: key.join("/"),
          input: Buffer.from(encode(input)).toString("base64"),
        },
      );
      return ActorSchema.parse((created as { actor: unknown }).actor);
    },
    async get(actorId: string) {
      const [actor] = ActorListSchema.parse(await call("GET", "/actors", { actor_ids: actorId })).actors;
      return actor;
    },
    // Lookup by key is exact right after a create. Listing by name catches up a few seconds later.
    async byKey(name: string, key: string[]) {
      return ActorListSchema.parse(await call("GET", "/actors", { name, key: key.join("/") })).actors;
    },
    async list(name: string) {
      const actors: EngineActor[] = [];
      let cursor: string | null | undefined;
      do {
        const page = ActorListSchema.parse(await call("GET", "/actors", { name, ...(cursor ? { cursor } : {}) }));
        actors.push(...page.actors);
        cursor = page.pagination?.cursor;
      } while (cursor);
      return actors;
    },
    // Calls an actor action through the Engine gateway. The gateway wakes a sleeping actor and
    // answers once it runs. The token stays in a header, never in the URL.
    async action(actorId: string, name: string, timeoutMs = 15_000) {
      const url = new URL(
        `/gateway/${encodeURIComponent(actorId)}/action/${encodeURIComponent(name)}`,
        options.endpoint,
      );
      url.searchParams.set("rvt-namespace", options.namespace);
      const reply = await send(url, "POST", { args: [] }, timeoutMs, { "x-rivet-encoding": "json" });
      return (reply as { output: unknown }).output;
    },
    async destroy(actorId: string) {
      await call("DELETE", `/actors/${encodeURIComponent(actorId)}`).catch((error) => {
        // Destroying an actor that is already gone is the goal, not a failure.
        if (!(error instanceof EngineError && error.status === 404)) throw error;
      });
    },
  };
}
