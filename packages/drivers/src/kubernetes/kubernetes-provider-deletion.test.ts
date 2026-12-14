import { expect, test } from "bun:test";
import { captureTermination, EVIDENCE_ANNOTATION, EVIDENCE_FINALIZER } from "./kubernetes-evidence";
import { confirmGceDeletions } from "./kubernetes-provider-deletion";
import { hasMatchingKubernetesTermination } from "./kubernetes-runtime-proof";

const providerId = "gce://test-project/europe-west1-b/worker";
const receipt = {
  namespace: "workspaces",
  jobUid: "job-uid",
  podUid: "pod-uid",
  nodeUid: "node-uid",
  providerId,
  operation: {
    name: "operation-123",
    targetId: "12345",
    targetLink: "https://www.googleapis.com/compute/v1/projects/test-project/zones/europe-west1-b/instances/worker",
    operationType: "delete",
    status: "DONE",
    insertTime: "2026-12-09T12:10:00Z",
    endTime: "2026-12-09T12:11:00Z",
  },
};

test("an evicted Pod can be released with a completed deletion receipt for its original worker", async () => {
  const job = {
    metadata: { uid: "job-uid", namespace: "workspaces", annotations: {} as Record<string, string> },
    spec: { suspend: true },
    status: { conditions: [{ type: "Failed", status: "True" }], active: 0 },
  };
  const pod = {
    metadata: {
      name: "pod",
      uid: "pod-uid",
      namespace: "workspaces",
      creationTimestamp: "2026-12-09T12:00:00Z",
      finalizers: [EVIDENCE_FINALIZER],
      annotations: {
        "pocketcoder.dev/termination-node": JSON.stringify({
          metadata: { uid: "node-uid", annotations: { "container.googleapis.com/instance_id": "12345" } },
          spec: { providerID: providerId },
        }),
      },
      ownerReferences: [{ uid: "job-uid", kind: "Job", controller: true }],
    },
    spec: { nodeName: "worker", containers: [{ name: "runner" }] },
    status: {
      phase: "Failed",
      reason: "Evicted",
      containerStatuses: [
        {
          name: "runner",
          containerID: "containerd://runner",
          state: { terminated: { exitCode: 137, reason: "ContainerStatusUnknown" } },
        },
      ],
    },
  };
  const run = async ([verb, resource, ...args]: string[]) => {
    const metadata = () => JSON.parse(args[args.indexOf("-p") + 1] ?? "{}").metadata;
    switch (`${verb} ${resource}`) {
      case "get job":
        return JSON.stringify(job);
      case "get pods":
        return JSON.stringify({ items: [pod] });
      case "get node":
        expect(args[0]).toBe("worker");
        return "";
      case "delete --raw":
        return "";
      case "patch job":
        Object.assign(job.metadata.annotations, metadata().annotations);
        return "";
      case "patch pod":
        if (!metadata().finalizers.includes(EVIDENCE_FINALIZER)) {
          expect(job.metadata.annotations[EVIDENCE_ANNOTATION]).toBeDefined();
        }
        Object.assign(pod.metadata, metadata());
        return "";
      default:
        throw new Error(`Unexpected operation ${verb} ${resource}`);
    }
  };

  const node = JSON.parse(pod.metadata.annotations["pocketcoder.dev/termination-node"]);
  await expect(
    confirmGceDeletions(async () => JSON.stringify(node), job, [pod], { worker: node }, { receipts: [receipt] }),
  ).resolves.toBeNull();
  const lookup = async (id: string) => {
    expect(id).toBe(providerId);
    return [receipt.operation];
  };
  const lost = { ...pod, metadata: { ...pod.metadata, deletionTimestamp: "2026-12-09T12:01:00Z" } };
  const source = { receipts: [], lookup };
  const replaced = {
    ...node,
    metadata: { ...node.metadata, annotations: { "container.googleapis.com/instance_id": "789" } },
  };
  expect(await confirmGceDeletions(run, job, [lost], { worker: replaced }, source)).toBeNull();
  expect(
    await confirmGceDeletions(run, job, [lost], { worker: { ...node, metadata: { uid: "node-uid" } } }, source),
  ).toBeNull();
  const manual = { receipts: [receipt] };
  expect(await confirmGceDeletions(run, job, [lost], { worker: replaced }, manual)).toBeNull();
  const legacy = { ...node, metadata: { uid: "node-uid" } };
  expect(await confirmGceDeletions(run, job, [lost], { worker: legacy }, manual)).toEqual([receipt]);
  const nodes = { worker: node };
  expect(await confirmGceDeletions(run, job, [lost], nodes, source)).toEqual([receipt]);
  expect(await confirmGceDeletions(async () => JSON.stringify(node), job, [lost], nodes, source)).toBeNull();
  expect(await confirmGceDeletions(run, job, [pod], nodes, source)).toBeNull();
  expect(
    await confirmGceDeletions(run, job, [lost], nodes, {
      receipts: [],
      lookup: async () => [{ ...receipt.operation, status: "RUNNING" }],
    }),
  ).toBeNull();
  await captureTermination(run, "job", 0, "job-uid", "workspaces", { receipts: [receipt] });
  expect(pod.metadata.finalizers).not.toContain(EVIDENCE_FINALIZER);
  const proof = JSON.parse(job.metadata.annotations[EVIDENCE_ANNOTATION] ?? "null");
  expect(proof.pods[0].status.containerStatuses[0].state.terminated.reason).toBe("ContainerStatusUnknown");
  expect(proof.providerDeletions).toEqual([receipt]);
  expect(hasMatchingKubernetesTermination({ jobUid: "job-uid" }, proof)).toBe(true);

  for (const invalid of [
    { ...receipt, jobUid: "different-job" },
    { ...receipt, operation: { ...receipt.operation, targetId: "789" } },
    { ...receipt, podUid: "different-pod" },
    { ...receipt, nodeUid: "different-node" },
    { ...receipt, operation: { ...receipt.operation, status: "RUNNING" } },
    { ...receipt, operation: { ...receipt.operation, error: { errors: [{ code: "FAILED" }] } } },
    { ...receipt, operation: { ...receipt.operation, insertTime: "2026-12-09T11:00:00Z" } },
    { ...receipt, operation: { ...receipt.operation, targetLink: `${receipt.operation.targetLink}-replacement` } },
  ]) {
    expect(hasMatchingKubernetesTermination({ jobUid: "job-uid" }, { ...proof, providerDeletions: [invalid] })).toBe(
      false,
    );
  }
  expect(hasMatchingKubernetesTermination({ jobUid: "job-uid" }, { ...proof, providerDeletions: [] })).toBe(false);
});
