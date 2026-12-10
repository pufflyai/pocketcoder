import { expect, test } from "bun:test";
import { sha256Hex } from "@pstdio/pocketcoder-contracts";
import { openSandbox } from "./agentos-sandbox";
import { stageSessionInputs } from "./session-inputs";

test("verified attachment bytes are readable, read-only and removed after the turn", async () => {
  const workspace = await openSandbox();
  const data = "retained input";
  const fileId = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  let downloads = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      downloads++;
      expect(request.headers.get("authorization")).toBe("Bearer request-grant");
      expect(new URL(request.url).pathname).toBe(`/manifest/${fileId}`);
      return new Response(data);
    },
  });
  const grant = { url: `http://127.0.0.1:${server.port}/manifest`, token: "request-grant" };
  const entry = {
    fileId,
    digest: `sha256:${sha256Hex(new TextEncoder().encode(data))}`,
    sizeBytes: Buffer.byteLength(data),
    name: "reference.txt",
    mediaType: "text/plain",
  };
  try {
    const input = await stageSessionInputs(workspace.filesystem, sessionId, grant, [entry], AbortSignal.timeout(5000));
    try {
      expect(await workspace.sandbox.readFile(`${input.directory}/${fileId}`)).toEqual(new TextEncoder().encode(data));
      await expect(workspace.sandbox.writeFile(`${input.directory}/${fileId}`, "changed")).rejects.toThrow();
      const result = await workspace.sandbox.exec(`cat "${input.directory}/${fileId}"`, { cwd: "/workspace" });
      expect(result.stdout, JSON.stringify(result)).toBe(data);
    } finally {
      await input.close();
    }
    expect(await workspace.sandbox.exists(`${input.directory}/${fileId}`)).toBe(false);
    await expect(
      stageSessionInputs(
        workspace.filesystem,
        sessionId,
        grant,
        [{ ...entry, digest: `sha256:${"f".repeat(64)}` }],
        AbortSignal.timeout(5000),
      ),
    ).rejects.toThrow("Input digest does not match");
    expect(await workspace.sandbox.exists(`${input.directory}/${fileId}`)).toBe(false);
    const before = downloads;
    await expect(
      stageSessionInputs(workspace.filesystem, sessionId, grant, [entry, entry], AbortSignal.timeout(5000)),
    ).rejects.toMatchObject({ code: "EEXIST" });
    expect(downloads - before).toBe(1);
  } finally {
    await server.stop(true);
    await workspace.dispose();
  }
}, 30_000);
