import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { ExtensionConnectionRequest } from "@pstdio/sdk/extensions";
import { createMemoryStorage, makeCommandContext } from "@pstdio/sdk/testing";
import { listRuns, showRun } from "./commands";
import type { RunRecord } from "./jobs";

test("a completed run with 2,000 artifacts can be listed and read again", async () => {
  const storage = createMemoryStorage();
  const record: RunRecord = {
    runId: "run-1",
    workspaceId: "workspace-1",
    requestId: "request-1",
    incarnationId: "incarnation-1",
    startedAt: "2026-01-01T00:00:00.000Z",
    template: { name: "remote-tests", version: "1.0.0" },
    repository: "app",
    source: { revision: "a".repeat(40), baseRef: "origin/main", baseSha: "a".repeat(40) },
    command: "bun test",
    artifacts: ["reports"],
    timeoutSeconds: 30,
  };
  await storage.set(`run:${record.runId}`, record);

  const bytes = new TextEncoder().encode("test result");
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const objects = Array.from({ length: 2000 }, (_, index) => ({
    objectId: `object-${index}`,
    name: `outputs/reports/results-for-all-workspaces/test-case-${index}/report.json`,
    sizeBytes: bytes.length,
    digest,
  }));
  let requests = 0;
  let output = "";
  const ctx = makeCommandContext({
    storage,
    params: {},
    overrides: {
      workspaces: { getDefault: async () => ({ id: "default", rootPath: "/test-project" }) },
      settings: { all: async () => ({ templateVersion: "1.0.0" }) },
      connections: {
        async request<TBody>(_id: string, { path }: ExtensionConnectionRequest) {
          requests++;
          let response: unknown = { state: "completed" };
          const items = output && !path.includes("&cursor=") ? [{ seq: 1, content: output }] : [];
          const logs = { items, next_cursor: null };
          const execution = {
            phase: "terminal",
            cancel: null,
            outcome: { phase: "exited", exitCode: 0 },
            collection: { completeness: "complete", errors: [], objects },
          };
          if (path.includes("/logs?")) response = logs;
          if (path.includes("/executions/")) response = execution;
          return { status: 200, headers: {}, body: response as TBody };
        },
        async *stream() {
          yield { type: "data", data: bytes };
        },
      },
    },
  });
  const result = await showRun.run(ctx, { runId: record.runId });
  expect(result).toMatchObject({ status: "passed", exitCode: 0 });
  if (!("artifacts" in result)) throw new Error("Run is still running.");
  expect(result.artifacts.at(-1)).toMatchObject({
    name: objects[1999].name,
    sizeBytes: bytes.length,
    digest,
  });
  expect(result.artifacts).toHaveLength(2000);
  expect(await listRuns.run(ctx, {})).toMatchObject([{ runId: record.runId, status: "passed" }]);

  const requestsAfterCollection = requests;
  expect(await showRun.run(ctx, { runId: record.runId })).toEqual(result);
  const previous = { ...result, runId: "previous", artifacts: [] };
  await storage.set("run:previous", { ...record, runId: "previous", summary: previous });
  expect(await showRun.run(ctx, { runId: "previous" })).toEqual(previous);
  expect(requests).toBe(requestsAfterCollection);

  output = "newly collected log";
  const refreshed = await showRun.run(ctx, { runId: record.runId, refresh: true });
  expect(refreshed).toMatchObject({ status: "passed", tail: output });
  const requestsAfterRefresh = requests;
  expect(await showRun.run(ctx, { runId: record.runId })).toEqual(refreshed);
  expect(requests).toBe(requestsAfterRefresh);
});
