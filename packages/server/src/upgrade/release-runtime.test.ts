import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { WorkloadCapability, WorkloadTemplate } from "@pstdio/pocketcoder-contracts";
import { serviceExecutionTemplate } from "@pstdio/pocketcoder-db/testing";
import type { Store } from "@pstdio/pocketcoder-runtime-core";
import { SessionProducer, sessionResponse } from "@pstdio/pocketcoder-supervisor/testing";
import { fixtureTemplatePersistent } from "@pstdio/pocketcoder-testkit";
import { Hub } from "../control-channel/hub";
import { processDispatchFixture } from "../control-channel/process-dispatch-fixture.test";
import { sessionStorageCapacity } from "../sessions/storage-fixture.test";
import { probePaths, waitFor } from "./release-fixture.test";

export const REPORT = "company,total\nÅngström,42\n";

const CAPABILITIES: WorkloadCapability[] = [
  "explicit-start",
  "exact-exit",
  "targeted-cancel",
  "request-lookup",
  "deduplicated-accept",
  "stop-before-export",
  "unknown-outcome",
  "parallel-conversations",
  "explicit-publication",
];

// Failed workspaces keep their files, so they can be preserved and purged later.
export function persistentTemplate() {
  const parsed = fixtureTemplatePersistent();
  parsed.manifest.spec.persistence.checkpoint.onFailure = "retain-for-recovery";
  return parsed;
}

// A live workspace of the release that runs this file: its real dispatcher, supervisor and native
// session producer, with a local process in place of a container. The producer port and output
// folder are part of the template digest, so every phase reuses the seed's values.
export async function sessionRuntime(
  store: Store,
  root: string,
  ids: { principalId: string; templateId: string; port: number },
  phase: string,
) {
  const paths = probePaths(root);
  await mkdir(paths.outputs, { recursive: true });
  const report = join(paths.outputs, "report.csv");
  await writeFile(report, REPORT);
  const producer = new SessionProducer(join(paths.producer, phase), async (run) => {
    const message = String(run.acceptance.input.message);
    if (message.startsWith("wait")) {
      await new Promise((resolve) => run.signal.addEventListener("abort", resolve, { once: true }));
      return "canceled";
    }
    if (message.startsWith("publish")) run.publishFile?.({ path: report, name: "report.csv", mediaType: "text/csv" });
    run.emit("answer", "assistant", [{ type: "text", text: `done:${message}` }], { type: "final_response" });
  });
  const service = Bun.serve({
    hostname: "127.0.0.1",
    port: ids.port,
    fetch: (request) => sessionResponse(producer, request),
  });
  const port = Number(service.port);
  const configure = (source: WorkloadTemplate) => {
    serviceExecutionTemplate(source, port);
    const run = source.spec.operations.run;
    if (!run) throw new Error("Missing run operation");
    source.spec.operations = {
      message: {
        ...run,
        outputRoots: [paths.outputs],
        inputSchema: {
          type: "object",
          properties: { message: { type: "string" } },
          required: ["message"],
          additionalProperties: false,
        },
      },
    };
    for (const declared of Object.values(source.spec.services))
      for (const route of declared.routes) route.maxResponseBytes = 8 * 1024 * 1024;
  };
  // The fixture inserts its workspace into the shared store instead of opening its own.
  const shared = {
    store,
    directory: root,
    principal: { id: ids.principalId },
    template: { id: ids.templateId },
    parsed: persistentTemplate(),
    hub: new Hub(),
  };
  const f = await processDispatchFixture(configure, shared as never, {
    capabilities: CAPABILITIES,
    readCapacity: async () => sessionStorageCapacity(),
  });
  return {
    f,
    port,
    async settle(done: () => Promise<boolean>, what: string) {
      await waitFor(async () => {
        await f.dispatcher.tick();
        await f.dispatcher.drain();
        return done();
      }, what);
    },
    async close() {
      await f.dispose();
      await producer.shutdown();
      await service.stop(true);
    },
  };
}
