// Runs as a CronJob on the Engine pool. It is the only workload besides the Engine that
// reads the admin token. It keeps node pools configured, issues short-lived scoped tokens
// for workers and clients, and restarts workers so they pick up the new token.
import { readFileSync } from "node:fs";

const env = (name: string, fallback?: string) => {
  const value = process.env[name] ?? fallback;
  if (value === undefined) throw new Error(`${name} is required`);
  return value;
};

const engine = env("RIVET_ENDPOINT", "http://rivet-engine:6420");
const rivetNamespace = env("RIVET_NAMESPACE", "default");
const admin = readFileSync(env("ADMIN_TOKEN_FILE", "/run/secrets/rivet-admin/token"), "utf8").trim();
const kubeNamespace = readFileSync("/var/run/secrets/kubernetes.io/serviceaccount/namespace", "utf8").trim();
const kubeToken = readFileSync("/var/run/secrets/kubernetes.io/serviceaccount/token", "utf8").trim();
// JWT lifetimes are capped at one day by the Engine.
const tokenSeconds = Number(env("TOKEN_SECONDS", "86400"));

const crud = ["create", "read", "update", "delete", "list"];
// Reaching an actor through the gateway needs "read"; getOrCreate through it also needs "create".
const gateway = { resource: "actor_gateway", target: "any", operations: ["create", "read"] };
const grants = {
  "rivet-worker-token": [
    { resource: "node", target: "any", operations: crud },
    // RivetKit reads and registers its pool settings before reporting ready.
    { resource: "pool", target: "any", operations: ["read", "update"] },
    { resource: "actor", target: "any", operations: crud },
    gateway,
  ],
  "rivet-client-token": [{ resource: "actor", target: "any", operations: crud }, gateway],
};

async function call(url: string, init: RequestInit, token: string) {
  const response = await fetch(url, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...init.headers },
  });
  if (!response.ok)
    throw new Error(`${init.method ?? "GET"} ${new URL(url).pathname} ${response.status} ${await response.text()}`);
  return response.json();
}

const kube = (path: string, init: RequestInit) => call(`https://kubernetes.default.svc${path}`, init, kubeToken);

// PUT replaces the whole pool config, so every run writes the full reviewed settings.
async function configurePools() {
  const settings = JSON.parse(env("POOL_SETTINGS", "{}"));
  for (const pool of env("POOLS", "default").split(",")) {
    await call(
      `${engine}/pools/${pool}?namespace=${rivetNamespace}`,
      { method: "PUT", body: JSON.stringify(settings) },
      admin,
    );
  }
}

async function writeSecret(name: string, token: string) {
  const secret = {
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name, namespace: kubeNamespace },
    type: "Opaque",
    stringData: { token },
  };
  const path = `/api/v1/namespaces/${kubeNamespace}/secrets`;
  await kube(`${path}/${name}`, { method: "PUT", body: JSON.stringify(secret) }).catch(async (error: Error) => {
    if (!error.message.includes(" 404 ")) throw error;
    await kube(path, { method: "POST", body: JSON.stringify(secret) });
  });
}

async function issueTokens() {
  for (const [name, tokenGrants] of Object.entries(grants)) {
    const issued = await call(
      `${engine}/auth/tokens`,
      {
        method: "POST",
        body: JSON.stringify({ namespace: rivetNamespace, duration: tokenSeconds, grants: tokenGrants }),
      },
      admin,
    );
    await writeSecret(name, issued.token);
    console.log(JSON.stringify({ secret: name, expires: new Date(issued.expires_ts).toISOString() }));
  }
}

// Workers read their token once at startup. A rolling restart moves actors to new pods,
// which connect with the fresh token before the old one expires.
async function restartWorkers() {
  const restartedAt = new Date().toISOString();
  for (const deployment of env("WORKER_DEPLOYMENTS", "rivet-worker").split(",")) {
    await kube(`/apis/apps/v1/namespaces/${kubeNamespace}/deployments/${deployment}`, {
      method: "PATCH",
      headers: { "content-type": "application/strategic-merge-patch+json" },
      body: JSON.stringify({
        spec: { template: { metadata: { annotations: { "pocketcoder.dev/token-issued-at": restartedAt } } } },
      }),
    });
  }
}

await configurePools();
await issueTokens();
await restartWorkers();
