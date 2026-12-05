// A controller whose workspaces are Rivet actors, for live checks on a host with Docker: a real
// Rivet Engine, the PocketCoder worker, and the model lease gateway of the E2B live fixture.
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { RivetDriver } from "@pstdio/pocketcoder-drivers";
import { startRivetEngine, startRivetWorker } from "@pstdio/pocketcoder-drivers/testing";
import { loadConfig } from "@pstdio/pocketcoder-server/config";
import { startPocketCoderServer } from "@pstdio/pocketcoder-server/lifecycle";
import type { startLeaseGateway } from "../local/lease-gateway";
import { GATEWAY_POLICY, writePrincipals } from "./e2b-live-fixture";
import { freePort } from "./local-process";

type Lease = Awaited<ReturnType<typeof startLeaseGateway>>;

// names get one principal and key each; scopes adds to their session scopes. env adds controller
// settings, such as attach targets.
export async function rivetController(
  directory: string,
  lease: Lease,
  names: string[],
  scopes: string[],
  env: Record<string, string> = {},
) {
  await mkdir(resolve(directory, "templates"), { recursive: true });
  const engine = await startRivetEngine();
  const worker = await startRivetWorker(engine).catch(async (error) => {
    await engine.close();
    throw error;
  });
  // Pi runs in the worker and calls the model through the lease gateway with its session's lease.
  const template = worker.piTemplate({ url: `${lease.url}/v1`, model: "fixture", policyRef: GATEWAY_POLICY });
  await writeFile(resolve(directory, "templates", `${template.metadata.name}.json`), JSON.stringify(template));
  const { keyFiles, principalsFile } = await writePrincipals(directory, lease, template.metadata.name, {
    names,
    revoke: false,
    profile: {},
    scopes,
  });
  // Only the controller reads the Rivet client token and the issuer's CA.
  const token = await engine.clientToken();
  const tokenFile = resolve(directory, "rivet.token");
  await writeFile(tokenFile, token, { mode: 0o600 });
  const issuerCa = resolve(directory, "issuer-ca.pem");
  await writeFile(issuerCa, lease.ca);
  const port = freePort();
  const agentPort = freePort();
  const logs: string[] = [];
  const server = await startPocketCoderServer(
    loadConfig({
      POCKETCODER_DIR: resolve(directory, "data"),
      POCKETCODER_HTTP: `127.0.0.1:${port}`,
      POCKETCODER_AGENT_HTTP: `127.0.0.1:${agentPort}`,
      POCKETCODER_WORKSPACE_SERVER_URL: `http://127.0.0.1:${agentPort}`,
      POCKETCODER_WORKLOAD_LIMITS: JSON.stringify(template.spec.limits),
      POCKETCODER_TEMPLATE_DIR: resolve(directory, "templates"),
      POCKETCODER_PRINCIPALS_FILE: principalsFile,
      POCKETCODER_ISSUER_CA_FILE: issuerCa,
      POCKETCODER_DRIVER: "rivet",
      POCKETCODER_RIVET_ENDPOINT: engine.endpoint,
      POCKETCODER_RIVET_NAMESPACE: engine.namespace,
      POCKETCODER_RIVET_POOL: engine.pool,
      POCKETCODER_RIVET_TOKEN_FILE: tokenFile,
      ...env,
    }),
    { log: (line) => logs.push(line) },
  );
  // The provider's own inventory, read with the controller's client token.
  const inventory = new RivetDriver({
    endpoint: engine.endpoint,
    namespace: engine.namespace,
    pool: engine.pool,
    token: () => token,
  });
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    keyFiles,
    templateName: template.metadata.name,
    actors: () => inventory.list(),
    logs: () => logs.filter((line) => !line.includes("request.completed")).slice(-60),
    async close() {
      await server.stop();
      await worker.close();
      await engine.close();
    },
  };
}
