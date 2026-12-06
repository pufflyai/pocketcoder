// A consumer app built only on the published SDK, for the Rivet-to-E2B attach check. The check
// installs the packed SDK into an empty folder and runs one step of this file per process.
// Every step prints one JSON line. Lease tokens are read from files and never printed.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { PocketCoderClient, PocketCoderError } from "@pstdio/pocketcoder-sdk";

export interface AttachCheck {
  // The controller that runs the agent session (Rivet) and the one that runs the dev machine (E2B).
  agentUrl: string;
  targetUrl: string;
  keyFile: string;
  otherKeyFile: string;
  otherTargetKeyFile: string;
  session?: string;
  workspaceId?: string;
  leaseFile?: string;
  message?: string;
}

const check = JSON.parse(process.env.POCKETCODER_CHECK ?? "{}") as AttachCheck;
const read = (file: string) => readFileSync(file, "utf8").trim();
const client = (baseUrl: string, keyFile: string) => new PocketCoderClient({ baseUrl, apiKey: read(keyFile) });
const agent = client(check.agentUrl, check.keyFile);
const session = check.session ?? "";

async function outcome(call: () => Promise<unknown>) {
  try {
    return { status: 200, value: await call() };
  } catch (error) {
    if (!(error instanceof PocketCoderError)) throw error;
    return { status: error.status, code: error.code, message: error.message };
  }
}

async function turn(message: string) {
  const { requestId } = await agent.requests.submit(session, { requestId: randomUUID(), message, attachments: [] });
  for (const deadline = Date.now() + 300_000; Date.now() < deadline; await new Promise((r) => setTimeout(r, 250))) {
    const current = await agent.requests.get(session, requestId);
    if (current.state === "terminal" && current.collection.state === "settled")
      return { requestId, outcome: current.outcome, finalResponse: current.finalResponse };
  }
  throw new Error(`Turn ${requestId} did not settle`);
}

// Another tenant sees neither the session's target nor the dev machine, and its own session
// cannot use a lease issued for this one.
async function denied() {
  const other = client(check.agentUrl, check.otherKeyFile);
  const otherTarget = client(check.targetUrl, check.otherTargetKeyFile);
  const attach = { controller: "dev", workspaceId: check.workspaceId ?? "", lease: read(check.leaseFile ?? "") };
  const own = await other.sessions.create({ sessionId: randomUUID(), profile: "chat", owner: "mallory" });
  return {
    targetGet: await outcome(() => other.sessionTargets.get(session)),
    targetAttach: await outcome(() => other.sessionTargets.attach(session, attach)),
    targetDetach: await outcome(() => other.sessionTargets.detach(session)),
    leaseCreate: await outcome(() =>
      otherTarget.attachLeases.create(check.workspaceId ?? "", { session: own.sessionId }),
    ),
    leaseOnOwnSession: await outcome(() => other.sessionTargets.attach(own.sessionId, attach)),
  };
}

const steps: Record<string, () => Promise<unknown>> = {
  session: async () => agent.sessions.create({ sessionId: randomUUID(), profile: "chat", owner: "alice" }),
  attach: () =>
    outcome(() =>
      agent.sessionTargets.attach(session, {
        controller: "dev",
        workspaceId: check.workspaceId ?? "",
        lease: read(check.leaseFile ?? ""),
      }),
    ),
  target: () => agent.sessionTargets.get(session),
  detach: () => agent.sessionTargets.detach(session),
  turn: () => turn(check.message ?? ""),
  denied,
};

const step = steps[process.argv[2] ?? ""];
if (!step) throw new Error(`Unknown step ${process.argv[2]}`);
// Proves the SDK came from the installed package, not a workspace checkout.
console.log(JSON.stringify({ sdk: import.meta.resolve("@pstdio/pocketcoder-sdk"), result: await step() }));
