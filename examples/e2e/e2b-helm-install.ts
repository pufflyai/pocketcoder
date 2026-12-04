// Installs the Helm chart with driver e2b next to a self-hosted E2B installation
// (deploy/e2b-kubernetes) and reaches the installed controller through a port-forward.
// kubectl and helm must point at that cluster.
import { randomBytes } from "node:crypto";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { managed } from "@pstdio/pocketcoder-sdk";
import { localInputEnvironment } from "../local/input-environment";
import { type e2bLiveFixture, GATEWAY_POLICY } from "./e2b-live-fixture";
import { command, waitFor } from "./local-process";

const ROOT = resolve(import.meta.dir, "../..");
export const NAMESPACE = "pocketcoder";
const DATA = "/var/lib/pocketcoder/data";
const ISSUER = "/etc/pocketcoder/issuer";

type Live = Awaited<ReturnType<typeof e2bLiveFixture>>;

export const kubectl = (args: string[]) => command(["kubectl", ...args], { quiet: true });

export type HelmOptions = {
  controllerImage: string;
  agentClusterIP: string;
  workerCidrs: string[];
  nodeSelector: Record<string, string>;
  names: string[];
  profile?: Partial<managed.ProfileConfig>;
};

// Secrets go through files in the check's private folder, never through process arguments.
async function applySecret(live: Live, name: string, data: Record<string, string>) {
  const file = resolve(live.tempDir, `${name}.json`);
  const manifest = { apiVersion: "v1", kind: "Secret", metadata: { name, namespace: NAMESPACE }, stringData: data };
  await writeFile(file, JSON.stringify(manifest), { mode: 0o600 });
  await kubectl(["apply", "-f", file]);
}

function principals(live: Live, template: string, options: HelmOptions) {
  return {
    principals: options.names.map((name) => ({
      name,
      scopes: ["sessions:read", "sessions:write"],
      templates: [template],
      key: { target: { kind: "kubernetes-secret", namespace: NAMESPACE, name: `consumer-${name}`, key: "token" } },
      issuers: {
        [GATEWAY_POLICY]: {
          url: live.lease.config.url,
          tokenFile: `${ISSUER}/token`,
          policy: live.lease.config.policy,
        },
      },
      profiles: {
        chat: {
          template,
          issuer: GATEWAY_POLICY,
          placement: "shared",
          limits: { workspacesPerOwner: 1, sessionsPerWorkspace: 2 },
          ...options.profile,
        },
      },
    })),
  };
}

export async function installChart(live: Live, templateFile: string, options: HelmOptions) {
  const template = JSON.parse(await readFile(templateFile, "utf8")) as { metadata: { name: string } };
  await kubectl(["create", "namespace", NAMESPACE]);
  const keyFile = process.env.POCKETCODER_E2B_API_KEY_FILE as string;
  await applySecret(live, "e2b-team", { "team-api-key": (await readFile(keyFile, "utf8")).trim() });
  await applySecret(live, "pocketcoder-keys", {
    "auth-pepper": randomBytes(32).toString("base64url"),
    "secret-key": randomBytes(32).toString("base64url"),
  });
  await applySecret(live, "pocketcoder-issuer", {
    token: live.lease.config.authorization.replace(/^Bearer /, ""),
    "ca.pem": live.lease.ca,
  });

  const inputs = localInputEnvironment(DATA);
  const [repository, digest] = options.controllerImage.split("@") as [string, string];
  const values = {
    image: { repository, digest },
    store: { kind: "pglite" },
    keys: { secretName: "pocketcoder-keys" },
    driver: "e2b",
    e2b: {
      apiUrl: process.env.POCKETCODER_E2B_API_URL,
      sandboxUrl: process.env.POCKETCODER_E2B_SANDBOX_URL,
      namespace: live.namespace,
      apiKeySecret: { name: "e2b-team" },
      agentClusterIP: options.agentClusterIP,
      workerCidrs: options.workerCidrs,
      workloadLimits: JSON.parse(inputs.POCKETCODER_WORKLOAD_LIMITS),
      inputStorage: JSON.parse(inputs.POCKETCODER_INPUT_STORAGE),
    },
    templates: { files: { "rivet-pi.json": template } },
    principals: { config: principals(live, template.metadata.name, options) },
    extraEnv: [{ name: "POCKETCODER_ISSUER_CA_FILE", value: `${ISSUER}/ca.pem` }],
    extraVolumes: [{ name: "issuer", secret: { secretName: "pocketcoder-issuer", defaultMode: 0o400 } }],
    extraVolumeMounts: [{ name: "issuer", mountPath: ISSUER, readOnly: true }],
    nodeSelector: options.nodeSelector,
    networkPolicy: { enabled: true },
  };
  const valuesFile = resolve(live.tempDir, "values.json");
  await writeFile(valuesFile, JSON.stringify(values));
  const chart = resolve(ROOT, "deploy/helm/pocketcoder");
  await command(["helm", "install", "pc", chart, "-n", NAMESPACE, "-f", valuesFile, "--wait", "--timeout", "300s"], {
    quiet: true,
  });
  return { template: template.metadata.name };
}

// The controller writes each consumer key to its Secret. The check keeps a 0600 copy.
export async function consumerKey(live: Live, name: string) {
  const file = resolve(live.tempDir, `${name}.token`);
  await waitFor(
    async () => {
      const read = await kubectl(["-n", NAMESPACE, "get", "secret", `consumer-${name}`, "-o", "jsonpath={.data.token}"])
        .then((result) => result.stdout)
        .catch(() => "");
      if (!read) return false;
      await writeFile(file, Buffer.from(read, "base64"), { mode: 0o600 });
      return true;
    },
    120_000,
    `consumer key ${name}`,
  );
  await chmod(file, 0o600);
  return file;
}

// A port-forward to the installed controller's Service. Recreate it after the pod changes.
export async function forwardController() {
  const forward = Bun.spawn(["kubectl", "-n", NAMESPACE, "port-forward", "service/pocketcoder-server", ":7080"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = (forward.stdout as ReadableStream<Uint8Array>).getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  const port = /127\.0\.0\.1:(\d+)/.exec(first)?.[1];
  if (!port) throw new Error(`port-forward failed: ${first}`);
  return { baseUrl: `http://127.0.0.1:${port}`, close: () => forward.kill() };
}

// The E2B admin API names the worker each VM runs on.
export async function e2bAdmin() {
  const encoded = await kubectl(["-n", "e2b", "get", "secret", "e2b-api", "-o", "jsonpath={.data.ADMIN_TOKEN}"]);
  const token = Buffer.from(encoded.stdout, "base64").toString().trim();
  const call = async (path: string) => {
    const response = await fetch(`${process.env.POCKETCODER_E2B_API_URL}${path}`, {
      headers: { "X-Admin-Token": token },
    });
    if (!response.ok) throw new Error(`GET ${path} failed with ${response.status}`);
    return response.json();
  };
  type Node = { id: string; status: string };
  return {
    nodes: async () => ((await call("/nodes")) as Node[]).map(({ id, status }) => ({ id, status })),
    async workerOf(sandboxId: string) {
      for (const node of (await call("/nodes")) as Node[]) {
        const list = await call(`/nodes/${node.id}/sandboxes`).catch(() => null);
        if (JSON.stringify(list).includes(sandboxId)) return node.id;
      }
      return null;
    },
  };
}
