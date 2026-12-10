import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

type Resource = {
  apiVersion: string;
  kind: string;
  metadata: { name: string };
  spec?: Record<string, unknown>;
};

const ROOT = resolve(import.meta.dir, "..");
const ordinaryNodeAffinity = {
  nodeAffinity: {
    requiredDuringSchedulingIgnoredDuringExecution: {
      nodeSelectorTerms: [{ matchExpressions: [{ key: "e2b.dev/role", operator: "NotIn", values: ["worker"] }] }],
    },
  },
};

async function rewrite(path: string, changes: readonly [string, string][]) {
  let source = await readFile(path, "utf8");
  for (const [pattern, replacement] of changes) {
    if (!source.includes(pattern)) throw new Error(`${path} is missing ${pattern}`);
    source = source.replaceAll(pattern, replacement);
  }
  await writeFile(path, source);
}

async function kustomize(directory: string) {
  const child = Bun.spawn(["kubectl", "kustomize", directory], { stdout: "pipe", stderr: "pipe" });
  const [output, error, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (status !== 0) throw new Error(error.trim() || "Kustomize failed.");
  const parsed = Bun.YAML.parse(output) as Resource | Resource[];
  return (Array.isArray(parsed) ? parsed : [parsed]).filter((item) => item?.kind !== "Namespace");
}

async function runtimeResources(root: string) {
  const rivet = join(root, "rivet");
  await cp(join(ROOT, "rivet"), rivet, { recursive: true });
  await Promise.all([
    rewrite(join(rivet, "smoke/kustomization.yaml"), [["namespace: rivet", "namespace: pc247-release-namespace"]]),
    rewrite(join(rivet, "base/network-policy.yaml"), [
      ["kubernetes.io/metadata.name: pocketcoder", "kubernetes.io/metadata.name: pc247-release-namespace"],
    ]),
    rewrite(join(rivet, "base/worker.yaml"), [
      ["image: pocketcoder-rivet-worker", "image: PC247_WORKER_IMAGE"],
      ["env:\n", 'env:\n            - { name: POCKETCODER_WORKER_IMAGE, value: "PC247_WORKER_IMAGE" }\n'],
    ]),
    rewrite(join(rivet, "base/operator.yaml"), [["image: pocketcoder-rivet-worker", "image: PC247_OPERATOR_IMAGE"]]),
  ]);
  const [e2bResources, rivetResources] = await Promise.all([
    kustomize(join(ROOT, "e2b-kubernetes")),
    kustomize(join(rivet, "smoke")),
  ]);
  const worker = rivetResources.find((item) => item.kind === "Deployment" && item.metadata.name === "rivet-worker");
  const engine = rivetResources.find((item) => item.kind === "StatefulSet" && item.metadata.name === "rivet-engine");
  const operator = rivetResources.find((item) => item.kind === "CronJob" && item.metadata.name === "rivet-operator");
  const job = operator?.spec?.jobTemplate as { spec?: Record<string, unknown> } | undefined;
  if (!worker?.spec || !engine?.spec || !job?.spec) throw new Error("The Rivet profile is incomplete.");
  for (const spec of [worker.spec, engine.spec, job.spec]) {
    const pod = spec.template as { spec: Record<string, unknown> };
    pod.spec.affinity = ordinaryNodeAffinity;
  }
  const workerPod = worker.spec.template as { spec: Record<string, unknown> };
  workerPod.spec.topologySpreadConstraints = [
    {
      maxSkew: 1,
      topologyKey: "kubernetes.io/hostname",
      whenUnsatisfiable: "ScheduleAnyway",
      labelSelector: { matchLabels: { "app.kubernetes.io/name": "rivet-worker" } },
    },
  ];
  worker.spec.replicas = 919247;
  const bootstrap = {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: { namespace: "pc247-release-namespace", name: "rivet-operator-init-PC247_REVISION" },
    spec: { ...job.spec, ttlSecondsAfterFinished: 3600 },
  };
  return [...e2bResources, ...rivetResources, bootstrap];
}

async function patchValues(chart: string) {
  const path = join(chart, "values.yaml");
  const values = Bun.YAML.parse(await readFile(path, "utf8")) as {
    networkPolicy: { enabled: boolean; ingress: unknown[] };
    e2b: Record<string, unknown>;
    rivet: Record<string, unknown>;
  };
  values.networkPolicy = { enabled: true, ingress: [{ from: [{ podSelector: {} }], ports: [{ port: "http" }] }] };
  Object.assign(values.e2b, { apiKeySecret: { name: "pocketcoder-e2b-team-key", key: "team-api-key" } });
  Object.assign(values.rivet, {
    enabled: true,
    endpoint: "http://rivet-engine:6420",
    namespace: "default",
    pool: "default",
    tokenSecret: { name: "rivet-client-token", key: "token" },
  });
  const stack = { rivetWorkerImage: "", rivetOperatorImage: "", rivetWorkers: 1 };
  await writeFile(path, Bun.YAML.stringify({ ...values, driver: "e2b", stack, affinity: ordinaryNodeAffinity }));
}

export async function buildStackChart(destination: string) {
  const temporary = await mkdtemp(join(tmpdir(), "pocketcoder-stack-source-"));
  try {
    const resources = await runtimeResources(temporary);
    const chart = join(temporary, "chart");
    await cp(join(import.meta.dir, "pocketcoder"), chart, { recursive: true });
    await mkdir(join(chart, "stack"));
    const documents = resources.map((item) => JSON.stringify(item)).join("\n---\n");
    await Promise.all([
      patchValues(chart),
      rewrite(join(chart, "Chart.yaml"), [["name: pocketcoder\n", "name: pocketcoder-stack\n"]]),
      writeFile(join(chart, "stack/resources.yaml"), documents),
      cp(join(import.meta.dir, "stack/key-sync.ts"), join(chart, "stack/key-sync.ts")),
      cp(join(import.meta.dir, "stack/resources.yaml"), join(chart, "templates/stack-resources.yaml")),
      cp(join(import.meta.dir, "stack/smoke.yaml"), join(chart, "templates/stack-smoke.yaml")),
    ]);
    await mkdir(destination);
    await cp(chart, destination, { recursive: true });
  } finally {
    await rm(temporary, { force: true, recursive: true });
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { out: { type: "string" } } });
  if (!values.out) throw new Error("Provide an unused chart path with --out.");
  await buildStackChart(resolve(values.out));
}
