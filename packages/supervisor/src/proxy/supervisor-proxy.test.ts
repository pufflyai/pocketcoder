import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AgentFrame, ExecSpec } from "@pstdio/pocketcoder-contracts";
import { SupervisorProxy } from "./supervisor-proxy";

// Rivet actors share one worker process, so their session services answer in-process
// instead of on the template's fixed port.
test("relays a service request to the runtime's own fetch handler", async () => {
  const frames: Array<{ type: AgentFrame["type"]; payload: Record<string, unknown> }> = [];
  const seen: string[] = [];
  const exec = {
    services: {
      session: {
        baseUrl: "http://127.0.0.1:3284",
        required: true,
        healthPath: "/healthz",
        routes: [
          {
            method: "POST",
            path: "/executions/lookup",
            query: [],
            maxRequestBytes: 65_536,
            maxResponseBytes: 65_536,
            deadlineSeconds: 60,
            responseMode: "buffered",
          },
        ],
      },
    },
  } as unknown as ExecSpec;
  const proxy = new SupervisorProxy({
    exec: () => exec,
    isQuiescing: () => false,
    send: (type, payload) => {
      frames.push({ type, payload: payload as Record<string, unknown> });
      return true;
    },
    fetch: async (input, init) => {
      seen.push(`${init?.method} ${new URL(String(input)).pathname} ${Buffer.from(init?.body as Buffer).toString()}`);
      return new Response('{"phase":"running"}', { headers: { "content-type": "application/json" } });
    },
  });
  const requestId = randomUUID();
  await proxy.handle({
    type: "proxy_request",
    payload: {
      request_id: requestId,
      service: "session",
      method: "POST",
      path: "/executions/lookup",
      query: {},
      headers: { "content-type": "application/json" },
      body_b64: Buffer.from('{"execution":1}').toString("base64"),
      deadline_ms: 1_000,
    },
  } as unknown as Parameters<SupervisorProxy["handle"]>[0]);
  expect(seen).toEqual(['POST /executions/lookup {"execution":1}']);
  expect(frames).toEqual([
    {
      type: "proxy_response",
      payload: {
        request_id: requestId,
        status: 200,
        headers: { "content-type": "application/json" },
        body_b64: Buffer.from('{"phase":"running"}').toString("base64"),
      },
    },
  ]);
});
