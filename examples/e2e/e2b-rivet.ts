// Live check: one Rivet/Pi workspace on self-hosted E2B, driven by the released CLI and SDK.
// See e2b-live-fixture.ts for the host it needs.
import { randomUUID } from "node:crypto";
import { PocketCoderClient, TERMINAL_WORKSPACE_STATES } from "@pstdio/pocketcoder-sdk";
import { Sandbox } from "e2b";
import { LOCAL_PI_PRINCIPAL_SCOPES } from "../local/options";
import { issueExampleAccess } from "./administration";
import { responseText } from "./contract-messages";
import { e2bLiveFixture, GATEWAY_POLICY } from "./e2b-live-fixture";
import { command, waitFor } from "./local-process";

const live = await e2bLiveFixture();
const { connection, runId } = live;

async function startController(templateDir: string) {
  const { baseUrl, ownerKey } = await live.startController(templateDir);
  const issuer = await fetch(`${baseUrl}/v1/secrets/${GATEWAY_POLICY}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${ownerKey}`, "content-type": "application/json" },
    body: JSON.stringify({ type: "runtime-issuer", value: live.lease.config }),
  });
  if (!issuer.ok) throw new Error(`Gateway issuer configuration failed: ${await issuer.text()}`);
  const key = await issueExampleAccess(baseUrl, ownerKey, {
    name: `e2b-${runId}`,
    scopes: [...LOCAL_PI_PRINCIPAL_SCOPES],
    templates: ["*"],
    expiresAt: new Date(Date.now() + 60 * 60_000),
  });
  return { baseUrl, key };
}

async function cli(args: string[], baseUrl: string, key: string) {
  const env = { POCKETCODER_URL: baseUrl, POCKETCODER_KEY: key };
  return command(["bun", "packages/cli/src/index.ts", ...args], { env, quiet: true });
}

async function agentTurn(client: PocketCoderClient, workspaceId: string, message: string) {
  const conversationId = randomUUID();
  const accepted = await client.workspaceRequests.submit(workspaceId, {
    requestId: randomUUID(),
    conversationId,
    message,
    files: [],
  });
  const { requestId } = accepted.acceptance.execution;
  await waitFor(
    async () => Boolean((await client.workspaceRequests.get(workspaceId, requestId, conversationId)).finalizedAt),
    600_000,
    "Rivet/Pi turn",
  );
  const { items } = await client.conversations.read(workspaceId, conversationId, { limit: 200 });
  return responseText(items, 0);
}

let client: PocketCoderClient | undefined;
let workspaceId: string | undefined;
try {
  const template = await live.rivetTemplate();
  const { baseUrl, key } = await startController(template.directory);
  // The CLI's doctor runs its own probe workspace and correlated turn on E2B.
  const doctor = await cli(["doctor", "--template", "rivet-pi", "--turn-timeout-seconds", "300"], baseUrl, key);
  if (!doctor.stdout.includes("doctor: ok")) throw new Error(`doctor did not pass:\n${doctor.stdout}`);
  client = new PocketCoderClient({ baseUrl, apiKey: key });
  const startedAt = Date.now();
  const created = await client.workspaces.create({
    externalId: `e2b-live-${runId}`,
    templateName: "rivet-pi",
    launchInput: { example: "e2b-live-check" },
  });
  workspaceId = created.id;
  const ready = await client.workspaces.waitForReady(created, 300_000);
  const readyInMs = Date.now() - startedAt;
  const [vm] = await Sandbox.list({
    ...connection,
    query: { metadata: { "pocketcoder-workspace-id": workspaceId } },
  }).nextItems();
  if (!vm) throw new Error("E2B has no VM for the new workspace");
  const artifact = ready.provider_artifact;
  if (
    artifact?.kind !== "e2b-template" ||
    artifact.id !== vm.templateId ||
    artifact.build !== vm.metadata["pocketcoder-template-build"]
  )
    throw new Error("The recorded provider build does not match the E2B VM");
  const marker = `PC-212-${randomUUID()}`;
  const reply = await agentTurn(client, workspaceId, `Write pc212.txt containing: ${marker}`);
  const sandbox = await Sandbox.connect(vm.sandboxId, { ...connection, timeoutMs: 60_000 });
  const file = await sandbox.commands.run("docker exec pocketcoder-workspace cat /workspace/pc212.txt", {
    user: "root",
  });
  if (file.stdout.trim() !== marker) throw new Error(`Agent file has ${JSON.stringify(file.stdout)}`);
  await cli(["workspaces", "cancel", "--id", workspaceId], baseUrl, key);
  let terminalState = "";
  await waitFor(
    async () => {
      const { state } = await (client as PocketCoderClient).workspaces.get(workspaceId as string);
      terminalState = state;
      return TERMINAL_WORKSPACE_STATES.has(state);
    },
    120_000,
    "workspace cancel",
  );
  await waitFor(() => live.gone(vm.sandboxId), 120_000, "E2B VM termination");
  const revision = await live.revision();
  console.log(
    JSON.stringify(
      {
        revision,
        template: template.alias,
        doctor: doctor.stdout.split("\n").find((line) => line.includes("doctor: ok")),
        workspaceId,
        sandboxId: vm.sandboxId,
        providerArtifact: artifact,
        readyInMs,
        reply,
        file: file.stdout.trim(),
        terminalState,
        vmTerminated: true,
      },
      null,
      2,
    ),
  );
} catch (error) {
  // The VM is gone after a failure, so its service output survives only in the controller.
  if (client && workspaceId) {
    const logs = await client.logs.list(workspaceId, { limit: 200 }).catch(() => undefined);
    for (const chunk of logs?.items ?? []) process.stdout.write(`[workspace ${chunk.stream}] ${chunk.content}`);
  }
  throw error;
} finally {
  await live.close();
}
