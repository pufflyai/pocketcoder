import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildStackChart } from "./stack-chart";

const digest = `sha256:${"a".repeat(64)}`;

test.skipIf(!Bun.which("helm") || !Bun.which("kubectl"))(
  "one chart renders the controller and both runtimes",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "pocketcoder-stack-chart-"));
    const chart = join(root, "pocketcoder");
    try {
      await buildStackChart(chart);
      const packaged = Bun.spawnSync(["helm", "package", chart, "--version", "0.9.0", "--destination", root]);
      expect(packaged.exitCode, packaged.stderr.toString()).toBe(0);
      const args = [
        "helm",
        "template",
        "pocketcoder",
        join(root, "pocketcoder-stack-0.9.0.tgz"),
        "--namespace",
        "runtime",
        "--set",
        `image.repository=registry.example/controller,image.digest=${digest}`,
        "--set",
        "store.database.urlSecret.name=postgres-url,keys.secretName=controller-keys",
        "--set",
        "e2b.workloadLimits.deadlineSeconds=1800,e2b.inputStorage.root=/var/lib/pocketcoder/data/inputs",
        "--set",
        "e2b.apiUrl=http://10.0.0.3:3000,e2b.sandboxUrl=http://10.0.0.3:3002,e2b.namespace=runtime,e2b.agentClusterIP=10.43.200.82,e2b.workerCidrs={10.42.1.0/31,10.42.2.0/31}",
        "--set",
        `rivet.workerNamespace=runtime,stack.rivetWorkerImage=registry.example/workspace-worker@${digest},stack.rivetOperatorImage=registry.example/rivet-operator@${digest},stack.rivetWorkers=2`,
      ];
      const output = Bun.spawnSync(args);
      expect(output.stderr.toString(), output.stderr.toString()).toBe("");
      expect(output.exitCode).toBe(0);
      const manifests = output.stdout.toString();
      const documents = Bun.YAML.parse(manifests) as {
        kind: string;
        metadata: { name: string; namespace?: string };
        data?: Record<string, string>;
        spec?: Record<string, unknown>;
      }[];
      const resource = (kind: string, name: string) =>
        documents.find((item) => item?.kind === kind && item.metadata.name === name);

      expect(resource("Deployment", "pocketcoder-server")).toBeDefined();
      expect(resource("StatefulSet", "e2b-control")?.metadata.namespace).toBe("e2b");
      expect(resource("DaemonSet", "orchestrator")?.metadata.namespace).toBe("e2b");
      expect(resource("StatefulSet", "rivet-engine")?.metadata.namespace).toBe("runtime");
      expect(resource("Deployment", "rivet-worker")).toMatchObject({
        metadata: { namespace: "runtime" },
        spec: {
          replicas: 2,
          template: {
            spec: {
              containers: [
                {
                  image: `registry.example/workspace-worker@${digest}`,
                  env: expect.arrayContaining([
                    { name: "POCKETCODER_WORKER_IMAGE", value: `registry.example/workspace-worker@${digest}` },
                  ]),
                },
              ],
            },
          },
        },
      });
      expect(resource("Job", "rivet-operator-init-1")).toBeDefined();
      expect(resource("Job", "pocketcoder-stack-smoke")).toBeDefined();
      expect(resource("NetworkPolicy", "pocketcoder-controller")?.spec?.ingress).toContainEqual({
        from: [{ podSelector: {} }],
        ports: [{ port: "http" }],
      });
      expect(resource("Job", "pocketcoder-e2b-key-sync-1")?.metadata.namespace).toBe("e2b");
      expect(manifests).toContain("name: POCKETCODER_RIVET_TOKEN_FILE");
      expect(manifests).toContain("secretName: pocketcoder-e2b-team-key");
      const cluster = documents.find(
        (item) => item?.kind === "ConfigMap" && item.metadata.name.startsWith("e2b-cluster-"),
      );
      expect(cluster?.data?.ALLOW_SANDBOX_INTERNAL_CIDRS).toBe("10.43.200.82/32");
      const wrongNamespace = Bun.spawnSync([...args, "--set", "rivet.workerNamespace=elsewhere"]);
      expect(wrongNamespace.exitCode).not.toBe(0);
      expect(wrongNamespace.stderr.toString()).toContain("Set rivet.workerNamespace to the release namespace");
      expect(manifests.includes("REPLACE_CONTROL_IP")).toBe(false);
      expect(manifests.includes("replace-with-digest")).toBe(false);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  },
);
