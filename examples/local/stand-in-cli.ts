// A stand-in for a consumer's CLI, built into an agentOS package by stand-in-package.ts. Like a real
// consumer CLI it reads its API address and its expiring token from the environment the template
// gives the agent's shell, and it never sees how the token was issued.
import { readFileSync } from "node:fs";

declare const STAND_IN_VERSION: string;

async function whoami() {
  const token = readFileSync(process.env.STAND_IN_TOKEN_FILE ?? "", "utf8").trim();
  const response = await fetch(`${process.env.STAND_IN_API_URL}/v1/whoami`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    console.log(`stand-in ${STAND_IN_VERSION} refused (${response.status})`);
    process.exitCode = 1;
    return;
  }
  const body = (await response.json()) as { owner: string; session: string };
  console.log(`stand-in ${STAND_IN_VERSION} owner=${body.owner} session=${body.session}`);
}

// agentOS runs the package as CommonJS, which has no top-level await.
const command = process.argv[2];
if (command === "--version") console.log(`stand-in ${STAND_IN_VERSION}`);
else if (command === "whoami") void whoami();
else {
  console.log("usage: stand-in --version | whoami");
  process.exitCode = 2;
}
