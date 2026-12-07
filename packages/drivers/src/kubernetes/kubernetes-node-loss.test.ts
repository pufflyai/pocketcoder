import { expect, test } from "bun:test";
import { captureTermination, EVIDENCE_ANNOTATION, EVIDENCE_FINALIZER } from "./kubernetes-evidence";
import type { Resource } from "./kubernetes-evidence-types";
import { gceInstanceMissing } from "./kubernetes-node-loss";
import { hasMatchingKubernetesTermination } from "./kubernetes-runtime-proof";

const providerID = "gce://example-project/europe-west1-b/removed-worker";
const node = { metadata: { uid: "original-node" }, spec: { providerID } };

function evictedWorkspace() {
  const job: Resource = {
    metadata: { uid: "job-uid", resourceVersion: "1", deletionTimestamp: "2026-12-03T17:10:00Z", annotations: {} },
    spec: { suspend: true },
    status: { conditions: [{ type: "Failed", status: "True" }] },
  };
  const pod: Resource = {
    metadata: {
      name: "test-pod",
      uid: "pod-uid",
      deletionTimestamp: "2026-12-03T17:00:00Z",
      finalizers: [EVIDENCE_FINALIZER],
      ownerReferences: [{ kind: "Job", controller: true, uid: "job-uid" }],
      annotations: { "pocketcoder.dev/termination-node": JSON.stringify(node) },
    },
    spec: {
      nodeName: "removed-worker",
      containers: [{ name: "workspace" }],
      initContainers: [{ name: "test-docker" }],
    },
    status: {
      containerStatuses: [
        {
          name: "workspace",
          containerID: "containerd://test",
          state: {
            terminated: {
              reason: "Error",
              exitCode: 137,
              finishedAt: "2026-12-03T17:00:00Z",
              containerID: "containerd://test",
            },
          },
        },
      ],
      initContainerStatuses: [
        {
          name: "test-docker",
          state: { terminated: { reason: "ContainerStatusUnknown", exitCode: 137 } },
        },
      ],
    },
  };
  const run = async (args: string[]) => {
    const [verb, kind] = args;
    if (verb === "get" && kind === "job") return JSON.stringify(job);
    if (verb === "get" && kind === "pods") return JSON.stringify({ items: [pod] });
    if (verb === "get" && kind === "node") return "";
    if (verb === "patch" && kind === "job") {
      Object.assign(
        job.metadata.annotations as Record<string, string>,
        JSON.parse(args.at(-1) as string).metadata.annotations,
      );
      return "";
    }
    if (verb === "patch" || verb === "delete") return "";
    throw new Error(`Unexpected Kubernetes request ${args.join(" ")}`);
  };
  return { job, pod, run };
}

test("records valid termination evidence when the worker VM is gone and the sidecar has no exit record", async () => {
  const { job, run } = evictedWorkspace();
  await captureTermination(run, "test-job", 0, "job-uid", "workspaces", async (observedProviderID) => {
    expect(observedProviderID).toBe(providerID);
    return true;
  });
  const proof = JSON.parse(job.metadata.annotations?.[EVIDENCE_ANNOTATION] ?? "null");
  expect(hasMatchingKubernetesTermination({ jobUid: "job-uid" }, proof)).toBe(true);
  expect(hasMatchingKubernetesTermination({ jobUid: "other-job" }, proof)).toBe(false);
  expect(proof.nodes["removed-worker"].spec.providerID).toBe(providerID);
  proof.missingInstances["removed-worker"].nodeUid = "another-node";
  expect(hasMatchingKubernetesTermination({ jobUid: "job-uid" }, proof)).toBe(false);
});

test("keeps a workspace terminating when the cloud API cannot prove the worker VM is gone", async () => {
  const { job, run } = evictedWorkspace();
  await expect(captureTermination(run, "test-job", 0, "job-uid", "workspaces", async () => false)).rejects.toThrow(
    "Termination evidence unavailable",
  );
  expect(job.metadata.annotations?.[EVIDENCE_ANNOTATION]).toBeUndefined();
}, 10_000);

test("records genuine container exits even after Kubernetes forgets the node", async () => {
  const { job, pod, run } = evictedWorkspace();
  delete pod.metadata.annotations;
  delete pod.spec.initContainers;
  delete pod.status?.initContainerStatuses;
  await captureTermination(run, "test-job", 0, "job-uid", "workspaces", async () => {
    throw new Error("Complete exit records already prove termination");
  });
  const proof = JSON.parse(job.metadata.annotations?.[EVIDENCE_ANNOTATION] ?? "null");
  expect(hasMatchingKubernetesTermination({ jobUid: "job-uid" }, proof)).toBe(true);
});

test("rechecks that the Job is stopped before saving VM deletion evidence", async () => {
  const { job, run } = evictedWorkspace();
  await expect(
    captureTermination(run, "test-job", 0, "job-uid", "workspaces", async () => {
      job.spec.suspend = false;
      job.status = { conditions: [] };
      return true;
    }),
  ).rejects.toThrow("Job suspension unconfirmed");
  expect(job.metadata.annotations?.[EVIDENCE_ANNOTATION]).toBeUndefined();
});

test("only a Compute Engine instance not-found response proves VM deletion", async () => {
  const responses = [
    Response.json({ access_token: "fixture" }),
    Response.json({ error: { errors: [{ reason: "notFound" }] } }, { status: 404 }),
    Response.json({ access_token: "fixture" }),
    Response.json({ error: { errors: [{ reason: "forbidden" }] } }, { status: 403 }),
  ];
  const request = Object.assign(async () => responses.shift() as Response, { preconnect: fetch.preconnect });
  expect(await gceInstanceMissing(providerID, request)).toBe(true);
  await expect(gceInstanceMissing(providerID, request)).rejects.toThrow("HTTP 403");
});
