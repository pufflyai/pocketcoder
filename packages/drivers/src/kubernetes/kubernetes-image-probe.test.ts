import { expect, test } from "bun:test";
import { runImageProbe } from "./kubernetes-image-probe";

test.each(["bravo-workspace-node", undefined])("the image probe uses the scheduler for target %s", async (nodeName) => {
  const nodeSelector = { workload: "agent-workspace-bravo", "kubernetes.io/arch": "arm64" };
  const tolerations = [{ key: "onefin.com/workload", value: "agent-workspace-bravo", effect: "NoSchedule" }] as const;
  const submitted: Record<string, unknown>[] = [];
  await runImageProbe(
    async ([verb], input) => {
      if (verb === "create") submitted.push(JSON.parse(input ?? "{}").spec);
      return verb === "get" ? '{"status":{"phase":"Succeeded"}}' : "";
    },
    "workspace@sha256:123",
    ["cat", "/opt/pocketcoder/workload.json"],
    { imagePullPolicy: "IfNotPresent", uid: 10001, gid: 10001, nodeName, nodeSelector, tolerations: [...tolerations] },
  );

  expect(submitted).toHaveLength(1);
  const [spec] = submitted;
  expect(spec).not.toHaveProperty("nodeName");
  expect(spec).toMatchObject({ nodeSelector, tolerations });
  expect(spec?.affinity).toEqual(
    nodeName
      ? {
          nodeAffinity: {
            requiredDuringSchedulingIgnoredDuringExecution: {
              nodeSelectorTerms: [{ matchFields: [{ key: "metadata.name", operator: "In", values: [nodeName] }] }],
            },
          },
        }
      : undefined,
  );
});
