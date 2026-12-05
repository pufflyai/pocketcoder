import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionConnectionsApi } from "@pstdio/sdk/extensions";
import { buildLocalCiImage } from "../../../../examples/e2e/e2b-ci-image";
import { startPrivateGit } from "../../../../examples/e2e/private-git";
import { remoteTestsTemplate } from "../../../../examples/e2e/remote-tests-template";
import { localInputEnvironment } from "../../../../examples/local/input-environment";
import { connectionApi } from "./connection";

const repo = resolve(import.meta.dir, "../../../..");

async function run(args: string[], cwd: string, env: Record<string, string | undefined>) {
  const child = Bun.spawn(args, { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code) throw new Error(`Command failed: ${args.join(" ")}: ${stderr}`);
  return stdout.trim();
}

function freePort() {
  const listener = Bun.serve({ hostname: "0.0.0.0", port: 0, fetch: () => new Response() });
  const port = listener.port as number;
  listener.stop(true);
  return port;
}

// A Docker controller built from this checkout with the `remote-tests` template, whose
// repository is a local Git server. The extension reaches it the way the host connection does.
export async function startRemoteTestsController() {
  const root = await mkdtemp(join(tmpdir(), "pc-remote-testing-"));
  const tag = `pocketcoder-remote-testing:test-${randomUUID()}`;
  const operatorPort = freePort();
  const agentPort = freePort();
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    DOCKER_HOST: process.env.DOCKER_HOST,
    DOCKER_CONTEXT: process.env.DOCKER_CONTEXT,
    DOCKER_CONFIG: process.env.DOCKER_CONFIG,
    POCKETCODER_DIR: join(root, "data"),
    ...localInputEnvironment(root),
    POCKETCODER_STATE_DIR: join(root, "state"),
    POCKETCODER_HTTP: `127.0.0.1:${operatorPort}`,
    POCKETCODER_AGENT_HTTP: `0.0.0.0:${agentPort}`,
    POCKETCODER_WORKSPACE_SERVER_URL: `http://host.docker.internal:${agentPort}`,
    POCKETCODER_STORAGE_BACKEND: "filesystem",
    POCKETCODER_WORKSPACE_DATA_DIR: join(root, "workspaces"),
    POCKETCODER_CHECKPOINT_DIR: join(root, "checkpoints"),
  };
  await writeFile(join(root, "empty.env"), "");
  const cli = (...args: string[]) =>
    run([join(repo, "out/native/pocketcoder"), "--env-file", "empty.env", ...args], root, env);
  const git = await startPrivateGit(join(root, "git"), () => true);
  const stop = async () => {
    git.close();
    await cli("server", "stop").catch(() => {});
    // Checkouts belong to the workload user, so only a root container can remove them.
    const clean = ["docker", "run", "--rm", "--user", "0", "--entrypoint", "rm", "-v", `${root}:/data`];
    await run([...clean, tag, "-rf", "/data/workspaces"], repo, process.env).catch(() => {});
    await rm(root, { recursive: true, force: true });
    // Stopping the controller leaves its workload containers running.
    const left = await run(["docker", "ps", "-aq", "--filter", `ancestor=${tag}`], repo, process.env).catch(() => "");
    if (left) await run(["docker", "rm", "-f", ...left.split("\n")], repo, process.env).catch(() => {});
    await run(["docker", "image", "rm", "-f", tag], repo, process.env).catch(() => {});
  };
  try {
    const ci = await buildLocalCiImage(join(root, "image"), tag);
    await cli("server", "start");
    const expires = new Date(Date.now() + 1_800_000).toISOString();
    const issued = JSON.parse(await cli("superuser", "create", "--automation", "--expires", expires, "--json"));
    const send = (input: Parameters<ExtensionConnectionsApi["request"]>[1]) =>
      fetch(`http://127.0.0.1:${operatorPort}${input.path}`, {
        method: input.method,
        headers: { "content-type": "application/json", authorization: `Bearer ${issued.token}`, ...input.headers },
        body: input.body === undefined ? undefined : JSON.stringify(input.body),
      });
    const connections = {
      request: (async (_id, input) => {
        const response = await send(input);
        return { status: response.status, headers: Object.fromEntries(response.headers), body: await response.json() };
      }) as ExtensionConnectionsApi["request"],
      async *stream(_id: string, input: Parameters<ExtensionConnectionsApi["request"]>[1]) {
        const response = await send(input);
        yield { type: "response" as const, status: response.status, headers: Object.fromEntries(response.headers) };
        yield { type: "data" as const, data: new Uint8Array(await response.arrayBuffer()) };
        yield { type: "end" as const };
      },
    };
    const api = connectionApi(connections);
    const manifest = remoteTestsTemplate({
      ...ci,
      repositoryUrl: git.url("host.docker.internal"),
      resources: { cpu: "0.5", memory: "512Mi" },
      maxAge: "10m",
      checkoutBytes: 16 * 1024 * 1024,
      exportBytes: 16 * 1024 * 1024,
      exportFiles: 100,
    });
    await api.json("POST", "/v1/templates", JSON.parse(JSON.stringify({ manifest })));
    return { api, git, root, template: { name: manifest.metadata.name, version: manifest.spec.version }, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
