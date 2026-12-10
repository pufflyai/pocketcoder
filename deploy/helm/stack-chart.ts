import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

type Options = {
  chart: string;
  namespace: string;
  controlIp: string;
  agentIp: string;
  workerCidrs: string[];
  rivetWorkerImage: string;
  rivetOperatorImage: string;
  rivetWorkers: number;
};

type Resource = {
  apiVersion: string;
  kind: string;
  metadata: { name: string };
  spec?: Record<string, unknown>;
};

const ROOT = resolve(import.meta.dir, "..");
const PINNED_IMAGE = /^[^@\s]+@sha256:[a-f0-9]{64}$/;
const TEAM_SECRET = "pocketcoder-e2b-team-key";
const ordinaryNodeAffinity = {
  nodeAffinity: {
    requiredDuringSchedulingIgnoredDuringExecution: {
      nodeSelectorTerms: [{ matchExpressions: [{ key: "e2b.dev/role", operator: "NotIn", values: ["worker"] }] }],
    },
  },
};

function validate(options: Options) {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(options.namespace) || options.namespace === "e2b")
    throw new Error("Provide a controller namespace other than e2b.");
  if (!isIPv4(options.controlIp) || !isIPv4(options.agentIp) || options.controlIp === options.agentIp)
    throw new Error("Provide separate IPv4 addresses for the E2B control node and the agent Service.");
  if (
    !options.workerCidrs.length ||
    options.workerCidrs.some((cidr) => {
      const match = /^(.*)\/([1-9]|[12][0-9]|3[012])$/.exec(cidr);
      return !isIPv4(match?.[1] ?? "");
    })
  )
    throw new Error("Provide the IPv4 source CIDRs of the E2B workers.");
  if (![options.rivetWorkerImage, options.rivetOperatorImage].every((image) => PINNED_IMAGE.test(image)))
    throw new Error("Pin the separately built Rivet worker and operator images by digest.");
  if (!Number.isSafeInteger(options.rivetWorkers) || options.rivetWorkers < 1)
    throw new Error("Provide at least one Rivet worker.");
}

async function rewrite(path: string, changes: readonly [string | RegExp, string][]) {
  let source = await readFile(path, "utf8");
  for (const [pattern, replacement] of changes) source = source.replaceAll(pattern, replacement);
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

async function runtimeResources(root: string, options: Options) {
  const e2b = join(root, "e2b");
  const rivet = join(root, "rivet");
  await Promise.all([
    cp(join(ROOT, "e2b-kubernetes"), e2b, { recursive: true }),
    cp(join(ROOT, "rivet"), rivet, { recursive: true }),
  ]);
  await Promise.all([
    rewrite(join(e2b, "kustomization.yaml"), [
      ["REPLACE_CONTROL_IP", options.controlIp],
      ["10.43.200.81/32", `${options.agentIp}/32`],
    ]),
    rewrite(join(rivet, "smoke/kustomization.yaml"), [[/^namespace: rivet$/gm, `namespace: ${options.namespace}`]]),
    rewrite(join(rivet, "base/network-policy.yaml"), [
      ["kubernetes.io/metadata.name: pocketcoder", `kubernetes.io/metadata.name: ${options.namespace}`],
    ]),
    rewrite(join(rivet, "base/worker.yaml"), [
      ["image: pocketcoder-rivet-worker", `image: ${options.rivetWorkerImage}`],
      ["env:\n", `env:\n            - { name: POCKETCODER_WORKER_IMAGE, value: "${options.rivetWorkerImage}" }\n`],
    ]),
    rewrite(join(rivet, "base/operator.yaml"), [
      ["image: pocketcoder-rivet-worker", `image: ${options.rivetOperatorImage}`],
    ]),
  ]);
  const [e2bResources, rivetResources] = await Promise.all([kustomize(e2b), kustomize(join(rivet, "smoke"))]);
  const worker = rivetResources.find((item) => item.kind === "Deployment" && item.metadata.name === "rivet-worker");
  const engine = rivetResources.find((item) => item.kind === "StatefulSet" && item.metadata.name === "rivet-engine");
  const operator = rivetResources.find((item) => item.kind === "CronJob" && item.metadata.name === "rivet-operator");
  const job = operator?.spec?.jobTemplate as { spec?: Record<string, unknown> } | undefined;
  if (!worker?.spec || !engine?.spec || !job?.spec) throw new Error("The Rivet profile is incomplete.");
  for (const spec of [worker.spec, engine.spec, job.spec]) {
    const pod = spec.template as { spec: Record<string, unknown> };
    pod.spec.affinity = ordinaryNodeAffinity;
  }
  worker.spec.replicas = options.rivetWorkers;
  const bootstrap = {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: { namespace: options.namespace, name: "rivet-operator-init-REVISION" },
    spec: { ...job.spec, ttlSecondsAfterFinished: 3600 },
  };
  return { resources: [...e2bResources, ...rivetResources], bootstrap };
}

async function patchValues(chart: string, { namespace, controlIp, agentIp, workerCidrs }: Options) {
  const path = join(chart, "values.yaml");
  const values = Bun.YAML.parse(await readFile(path, "utf8")) as {
    networkPolicy: { enabled: boolean };
    e2b: Record<string, unknown>;
    rivet: Record<string, unknown>;
  };
  values.networkPolicy.enabled = true;
  Object.assign(values.e2b, {
    apiUrl: `http://${controlIp}:3000`,
    sandboxUrl: `http://${controlIp}:3002`,
    namespace,
    agentClusterIP: agentIp,
    workerCidrs,
    apiKeySecret: { name: TEAM_SECRET, key: "team-api-key" },
  });
  Object.assign(values.rivet, {
    enabled: true,
    endpoint: `http://rivet-engine.${namespace}.svc:6420`,
    namespace: "default",
    pool: "default",
    workerNamespace: namespace,
    tokenSecret: { name: "rivet-client-token", key: "token" },
  });
  await writeFile(path, Bun.YAML.stringify({ ...values, driver: "e2b", affinity: ordinaryNodeAffinity }));
}

export async function buildStackChart(options: Options) {
  validate(options);
  const temporary = await mkdtemp(join(tmpdir(), "pocketcoder-stack-source-"));
  try {
    const { resources, bootstrap } = await runtimeResources(temporary, options);
    const chart = join(temporary, "chart");
    await cp(join(import.meta.dir, "pocketcoder"), chart, { recursive: true });
    await mkdir(join(chart, "stack"));
    const documents = resources.map((item) => JSON.stringify(item)).join("\n---\n");
    await Promise.all([
      patchValues(chart, options),
      writeFile(join(chart, "stack/resources.yaml"), documents),
      writeFile(
        join(chart, "templates/rivet-init.yaml"),
        JSON.stringify(bootstrap).replace("REVISION", "{{ .Release.Revision }}"),
      ),
      cp(join(import.meta.dir, "stack/key-sync.ts"), join(chart, "stack/key-sync.ts")),
      readFile(join(import.meta.dir, "stack/resources.yaml"), "utf8").then((template) =>
        writeFile(
          join(chart, "templates/stack-resources.yaml"),
          template.replace("STACK_NAMESPACE", JSON.stringify(options.namespace)),
        ),
      ),
    ]);
    await mkdir(options.chart);
    await cp(chart, options.chart, { recursive: true });
  } finally {
    await rm(temporary, { force: true, recursive: true });
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      out: { type: "string" },
      namespace: { type: "string", default: "pocketcoder" },
      "control-ip": { type: "string" },
      "agent-ip": { type: "string" },
      "worker-cidr": { type: "string", multiple: true },
      "rivet-worker-image": { type: "string" },
      "rivet-operator-image": { type: "string" },
      "rivet-workers": { type: "string", default: "1" },
    },
  });
  if (!values.out) throw new Error("Provide an unused chart path with --out.");
  await buildStackChart({
    chart: resolve(values.out),
    namespace: values.namespace,
    controlIp: values["control-ip"] ?? "",
    agentIp: values["agent-ip"] ?? "",
    workerCidrs: values["worker-cidr"] ?? [],
    rivetWorkerImage: values["rivet-worker-image"] ?? "",
    rivetOperatorImage: values["rivet-operator-image"] ?? "",
    rivetWorkers: Number(values["rivet-workers"]),
  });
}
