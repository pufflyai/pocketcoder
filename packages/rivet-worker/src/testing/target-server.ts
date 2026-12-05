// Stands in for the controller's session target route over a local folder, so worker tests see
// the same requests, results and error envelopes as an attached E2B workspace gives. The full
// chain to a real E2B machine is checked by examples/e2e/rivet-attach-e2b.ts.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { type AttachOperation, SessionTargetCallSchema } from "@pstdio/pocketcoder-contracts";

const failure = (status: number, code: string, message: string) =>
  Response.json({ error: { code, message } }, { status });

export function startTargetServer(root: string) {
  const token = `grant-${crypto.randomUUID()}-${crypto.randomUUID()}`;
  const calls: AttachOperation[] = [];
  let ended = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.headers.get("authorization") !== `Bearer ${token}`)
        return failure(401, "auth.invalid_key", "A valid session target grant is required.");
      if (ended) return failure(401, "target.lease_ended", "The attach lease expired or was revoked.");
      const operation = SessionTargetCallSchema.parse(await request.json()).operation;
      calls.push(operation);
      try {
        return Response.json(await run(operation));
      } catch (error) {
        return failure(502, "relay.upstream_error", error instanceof Error ? error.message : String(error));
      }
    },
  });

  async function run(operation: AttachOperation) {
    if (operation.op === "read") return { contentBase64: (await readFile(operation.path)).toString("base64") };
    if (operation.op === "write") {
      await mkdir(dirname(operation.path), { recursive: true });
      await writeFile(operation.path, Buffer.from(operation.contentBase64, "base64"));
      return {};
    }
    if (operation.op !== "exec") throw new Error(`unexpected ${operation.op}`);
    const child = Bun.spawn(["sh", "-c", operation.command], {
      cwd: operation.cwd,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...operation.env },
      stdout: "pipe",
      stderr: "pipe",
      timeout: operation.timeoutMs,
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { exitCode, timedOut: child.signalCode === "SIGTERM", stdout, stderr };
  }

  return {
    grant: { url: `http://127.0.0.1:${server.port}/v1/agent/targets/session`, token, root },
    calls,
    end: () => {
      ended = true;
    },
    stop: () => server.stop(true),
  };
}
