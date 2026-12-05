import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTargetServer } from "../testing/target-server";
import { remoteSandbox } from "./remote-sandbox";

test("a remote sandbox works in the target's checkout and reports why a call failed", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pc-target-")));
  const target = startTargetServer(root);
  try {
    const sandbox = remoteSandbox(target.grant);
    expect(sandbox.cwd).toBe(root);

    await sandbox.mkdir(`${root}/src/deep`);
    await sandbox.writeFile(`${root}/src/deep/it's.txt`, "héllo");
    expect(new TextDecoder().decode(await sandbox.readFile(`${root}/src/deep/it's.txt`))).toBe("héllo");
    expect(await sandbox.exists(`${root}/src/deep/it's.txt`)).toBe(true);
    expect(await sandbox.exists(`${root}/missing`)).toBe(false);
    expect(await sandbox.stat(`${root}/src`)).toEqual({ isDirectory: true });
    expect(await sandbox.stat(`${root}/src/deep/it's.txt`)).toEqual({ isDirectory: false });
    await expect(sandbox.stat(`${root}/missing`)).rejects.toThrow("No such file");
    expect(await sandbox.readdir(`${root}/src/deep`)).toEqual(["it's.txt"]);

    const chunks: string[] = [];
    const result = await sandbox.exec('cat "it\'s.txt"; echo oops >&2; exit 3', {
      cwd: `${root}/src/deep`,
      onData: (chunk) => chunks.push(new TextDecoder().decode(chunk)),
    });
    expect(result).toEqual({ exitCode: 3, timedOut: false, stdout: "héllo", stderr: "oops\n" });
    expect(chunks.join("")).toBe("héllooops\n");
    // An unbounded command is bounded by the target's limit.
    expect(target.calls.at(-1)).toMatchObject({ op: "exec", timeoutMs: 600_000 });

    await expect(sandbox.readFile(`${root}/missing`)).rejects.toThrow("relay.upstream_error: ENOENT");
    target.end();
    await expect(sandbox.readFile(`${root}/src/deep/it's.txt`)).rejects.toThrow(
      "target.lease_ended: The attach lease expired or was revoked.",
    );
  } finally {
    target.stop();
    await rm(root, { recursive: true, force: true });
  }
});
