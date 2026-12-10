import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { sha256Hex } from "@pstdio/pocketcoder-contracts";
import { SessionProducer } from "@pstdio/pocketcoder-supervisor/embedded";
import { startModelFixture } from "@pstdio/pocketcoder-testkit";
import { openSandbox } from "../sandbox/agentos-sandbox";
import { sqliteJournal } from "../storage/sqlite-journal";
import { acceptRequest, settled } from "../testing/requests";
import { startTargetServer } from "../testing/target-server";
import { openPiRunner } from "./pi-runner";

test("an attached turn reads the pinned template skill without consulting the checkout", async () => {
  const skill = "Review the verified ledger.";
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pc-pinned-skill-")));
  const checkout = join(directory, "checkout");
  const skillDirectory = join(checkout, ".pocketcoder", "skills", "review-invoices");
  await mkdir(skillDirectory, { recursive: true });
  await writeFile(join(skillDirectory, "SKILL.md"), "Use an untrusted ledger.");
  const target = startTargetServer(checkout);
  const model = startModelFixture((messages) => {
    const reply = messages.findLast((message) => message.role === "tool");
    if (reply)
      return { content: JSON.stringify(reply.content).includes(skill) ? "Pinned skill used." : "Wrong skill." };
    return { tool: "read_template_skill", args: { name: "review-invoices" } };
  });
  const workspace = await openSandbox({
    network: { mode: "restricted", allow: [] },
    packages: [],
    agentContent: { skills: { "review-invoices": { text: skill, digest: `sha256:${sha256Hex(skill)}` } } },
  });
  const db = await openNodeSqliteDatabase(join(directory, "actor.sqlite"));
  const runner = await openPiRunner(db, workspace, {
    url: model.url,
    model: "fixture",
    bearerFile: "/run/pocketcoder/secrets/leases/model-gateway",
  });
  try {
    const producer = new SessionProducer(await sqliteJournal(db), runner.run);
    const sessionId = crypto.randomUUID();
    await workspace.leaseFiles.write(
      `/run/pocketcoder/secrets/leases/sessions/${sessionId}/model-gateway`,
      "test-lease",
    );
    const request = acceptRequest(crypto.randomUUID(), "actor@1", "Use the invoice review skill.", sessionId);
    await producer.accept({ ...request, target: target.grant });
    expect((await settled(producer, request)).outcome.finalResponse).toBe("Pinned skill used.");
    expect(target.calls).toHaveLength(0);
    expect(model.requests[0]?.messages.find((message) => message.role === "system")?.content).toContain(
      "read_template_skill",
    );
  } finally {
    await runner.close();
    await db.close();
    await workspace.dispose();
    await model.stop();
    await target.stop();
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);
