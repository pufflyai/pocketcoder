import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { executionInputManifestId, sha256Hex } from "@pstdio/pocketcoder-contracts";
import { executionFixture } from "@pstdio/pocketcoder-db/testing";
import { inputFixture } from "./input-fixture.test";
import { inputReference } from "./input-storage";
import { rivetInputs } from "./rivet-inputs";

test("a Rivet input grant reads only files pinned for its active execution", async () => {
  const f = await inputFixture();
  try {
    const run = await executionFixture(undefined, { base: f });
    const data = Buffer.from("source attachment");
    const file = inputReference(
      run.id,
      randomUUID(),
      "input.txt",
      "text/plain",
      data.length,
      `sha256:${sha256Hex(data)}`,
    );
    const workspace = await f.store.getWorkspace(run.id);
    if (!workspace) throw new Error("Missing registered workspace");
    await f.service.upload(
      f.principal.id,
      file,
      workspace.deadlineAt,
      new Response(data).body,
      AbortSignal.timeout(5000),
    );

    const acceptance = run.acceptance();
    const manifestId = executionInputManifestId(acceptance);
    await f.service.freeze(manifestId, workspace.id, run.runtime.incarnationId, [file.fileId]);
    const transfer = rivetInputs({
      store: f.store,
      inputs: f.service,
      agentUrl: "http://agent.test",
      key: "test-key",
      transferMs: 60000,
    });
    const grant = transfer.grant(acceptance, workspace);
    const request = new Request(`${grant.url}/${file.fileId}`, { headers: { authorization: `Bearer ${grant.token}` } });
    expect((await transfer.download(request, randomUUID(), file.fileId)).status).toBe(401);
    expect((await transfer.download(request, manifestId, randomUUID())).status).toBe(401);
    const response = await transfer.download(request, manifestId, file.fileId);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(data.toString());
    await f.service.finalize(manifestId);
    expect((await transfer.download(request, manifestId, file.fileId)).status).toBe(401);
  } finally {
    await f.dispose();
  }
}, 30_000);
