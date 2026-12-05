import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { digestOf, ProducerObservationSchema } from "@pstdio/pocketcoder-contracts";
import { envelope } from "./fixture.test";

async function waitFor(condition: () => Promise<boolean>, label: string) {
  const deadline = Date.now() + 3000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await Bun.sleep(10);
  }
}

test("the Rivet producer acknowledges a canceled turn and completes the next turn", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pc-rivet-cancel-"));
  const binary = join(directory, "sandbox-agent");
  const fixture = fileURLToPath(new URL("./rivet-cancel.fixture.ts", import.meta.url));
  await Bun.write(binary, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`);
  await chmod(binary, 0o700);
  const ready = Promise.withResolvers<string>();
  const producer = Bun.spawn(
    [
      process.execPath,
      "-e",
      'import { serveSessions } from "./serve"; process.send(serveSessions(["rivet"]).url.href);',
    ],
    {
      cwd: import.meta.dir,
      env: {
        POCKETCODER_SESSION_DIRECTORY: join(directory, "sessions"),
        POCKETCODER_SESSION_PORT: "0",
        RIVET_AGENT: "fixture",
        RIVET_WORKSPACE: directory,
        SANDBOX_AGENT_BIN: binary,
      },
      stdout: "ignore",
      stderr: "inherit",
      ipc: (url: string) => ready.resolve(url),
    },
  );
  try {
    const url = await Promise.race([
      ready.promise,
      producer.exited.then((code) => {
        throw new Error(`Rivet producer exited before startup (${code})`);
      }),
    ]);
    const call = async (action: string, body: object) => {
      const response = await fetch(new URL(`executions/${action}`, url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(6000),
      });
      expect(response.status).toBe(200);
      return ProducerObservationSchema.parse(await response.json());
    };

    const first = envelope();
    const { fingerprint: _, ...original } = first.acceptance;
    const facts = { ...original, input: { message: "Hold this prompt" } };
    const busy = { ...first, acceptance: { ...facts, fingerprint: digestOf(facts) } };
    const { execution, fingerprint } = busy.acceptance;
    await call("accept", busy);
    await waitFor(() => Bun.file(join(directory, "prompt-held")).exists(), "the held prompt");
    const target = { execution, fingerprint };
    expect(await call("cancel", target)).toMatchObject({ phase: "canceled" });
    expect(await call("ack", target)).toMatchObject({ phase: "canceled" });

    const next = envelope();
    next.conversationIdentity.conversation_id = busy.conversationIdentity.conversation_id;
    await call("accept", next);
    await waitFor(async () => {
      const result = await call("lookup", { execution: next.acceptance.execution });
      if (result.phase !== "terminal") return false;
      expect(result.outcome).toMatchObject({ status: "completed" });
      return true;
    }, "the turn after cancel");
  } finally {
    producer.kill("SIGTERM");
    await producer.exited;
    await rm(directory, { recursive: true, force: true });
  }
}, 10_000);
