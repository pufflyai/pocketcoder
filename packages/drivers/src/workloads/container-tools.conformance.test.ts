import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { localShell } from "../testing";
import { containerTools } from "./container-tools";

// Runs the tools against a real container, as the E2B driver does inside its VM.
const image = process.env.POCKETCODER_CONTAINER_TOOLS_IMAGE ?? "alpine:3.20";
const available =
  Bun.spawnSync(["docker", "info"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0 &&
  Bun.spawnSync(["docker", "image", "inspect", image], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;

describe.skipIf(!available)("container tools", () => {
  const name = `pocketcoder-tools-${randomUUID()}`;
  const tools = containerTools(localShell(), name);

  beforeAll(() => {
    // A non-root workload user with a checkout folder, like a dev machine's workload container.
    const run = ["docker", "run", "-d", "--name", name, "--user", "1000:1000", "--tmpfs", "/srv/app:uid=1000,gid=1000"];
    Bun.spawnSync([...run, image, "sleep", "300"], { stdout: "ignore" });
  });
  afterAll(() => {
    Bun.spawnSync(["docker", "rm", "-f", name], { stdout: "ignore", stderr: "ignore" });
  });

  test("writes, reads and runs commands as the workload user in its folder", async () => {
    const bytes = new Uint8Array([0, 1, 2, 255, ...new TextEncoder().encode("binary-safe\n")]);
    await tools.write("/srv/app/data.bin", bytes);
    expect(await tools.read("/srv/app/data.bin")).toEqual(bytes);
    const result = await tools.exec({
      command: 'id -u; pwd; echo "$GREETING"; echo oops >&2; exit 3',
      cwd: "/srv/app",
      env: { GREETING: "hello" },
      timeoutMs: 30_000,
    });
    expect(result).toEqual({ exitCode: 3, timedOut: false, stdout: "1000\n/srv/app\nhello\n", stderr: "oops\n" });
  });

  test("reports a missing file and a timed out command", async () => {
    await expect(tools.read("/srv/app/missing.txt")).rejects.toThrow(/No such file/);
    const started = Date.now();
    const result = await tools.exec({ command: "sleep 41 & sleep 42", cwd: "/srv/app", timeoutMs: 1000 });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBeNull();
    expect(Date.now() - started).toBeLessThan(15_000);
    // The command is gone from the container, not left running.
    // Read from /proc, because slim images have no `ps`.
    const list = "for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline; echo; done 2>/dev/null";
    const left = await tools.exec({ command: `${list} | grep -c '^sleep 4[12]' || true`, cwd: "/", timeoutMs: 10_000 });
    expect(left.stdout.trim()).toBe("0");
  });
});
