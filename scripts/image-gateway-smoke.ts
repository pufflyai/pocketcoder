import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { imageCommand } from "./image-tools";

export async function probeGatewayImage(directory: string, image: string) {
  const config = join(directory, "gateway.json");
  await writeFile(config, JSON.stringify({ publicOrigin: "https://gateway.example.com", tenants: [] }));
  await chmod(config, 0o644);
  const container = await imageCommand(
    [
      "docker",
      "run",
      "--detach",
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "-p",
      "127.0.0.1::8080",
      "--mount",
      `type=bind,src=${config},dst=/run/pocketcoder-gateway/config.json,readonly`,
      "--tmpfs",
      "/var/lib/pocketcoder-gateway:uid=1000,gid=1000,mode=0700",
      image,
    ],
    { capture: true },
  );
  try {
    const address = await imageCommand(["docker", "port", container, "8080/tcp"], { capture: true });
    const endpoint = `http://${address}`;
    for (let attempt = 0; attempt < 30; attempt++) {
      const health = await fetch(`${endpoint}/healthz`, { signal: AbortSignal.timeout(1000) }).catch(() => undefined);
      const payload = health?.ok ? await health.json() : undefined;
      if (payload && typeof payload === "object" && "status" in payload && payload.status === "ok") {
        const templates = await fetch(`${endpoint}/v1/templates`, { signal: AbortSignal.timeout(1000) });
        if (templates.status !== 401) throw new Error("Gateway image granted anonymous workspace access.");
        return { result: "passed", unauthenticatedStatus: templates.status };
      }
      await Bun.sleep(200);
    }
    await imageCommand(["docker", "logs", container]);
    throw new Error("The gateway image did not become ready.");
  } finally {
    await imageCommand(["docker", "rm", "--force", container]);
  }
}
