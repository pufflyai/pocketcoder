import type { ContainerStatus, Resource } from "./kubernetes-evidence-types";
import type { KubernetesCommand } from "./kubernetes-identity";
import {
  capturedNodeIdentity,
  type MissingInstances,
  TERMINATION_NODE_ANNOTATION as NODE_ANNOTATION,
  type NodeEvidence,
  podHasMissingInstance,
  recordMissingInstance,
  type VerifyInstanceMissing,
} from "./kubernetes-node-loss";

export function podHasStopped(pod: Resource) {
  const groups = [
    [pod.spec.containers, pod.status?.containerStatuses],
    [pod.spec.initContainers, pod.status?.initContainerStatuses],
    [pod.spec.ephemeralContainers, pod.status?.ephemeralContainerStatuses],
  ] as const;
  if (!pod.spec.containers?.length) return false;
  // Kubernetes binding rejects deletionTimestamp: this Pod can no longer start.
  if (!pod.spec.nodeName && pod.metadata.deletionTimestamp) return groups.every(([, statuses]) => !statuses?.length);
  return groups.every(
    ([spec, statuses]) =>
      (spec?.length ?? 0) === (statuses?.length ?? 0) &&
      (spec ?? []).every((container) => {
        const status = statuses?.find((candidate) => candidate.name === container.name);
        return (
          status?.containerID &&
          status.state.terminated?.containerID === status.containerID &&
          !["ContainerStatusUnknown", "NodeLost"].includes(status.state.terminated?.reason ?? "") &&
          status.state.terminated?.finishedAt &&
          Number.isInteger(status.state.terminated.exitCode)
        );
      }),
  );
}

export function podTerminationProof(pod: Resource) {
  // Never persist launch environment, volumes or delegated input in evidence.
  const node = capturedNodeIdentity(pod);
  return {
    metadata: {
      uid: pod.metadata.uid,
      ownerReferences: pod.metadata.ownerReferences,
      deletionTimestamp: pod.metadata.deletionTimestamp,
      ...(node ? { annotations: { [NODE_ANNOTATION]: JSON.stringify(node) } } : {}),
    },
    spec: {
      nodeName: pod.spec.nodeName,
      containers: pod.spec.containers?.map(({ name }) => ({ name })),
      initContainers: pod.spec.initContainers?.map(({ name }) => ({ name })),
      ephemeralContainers: pod.spec.ephemeralContainers?.map(({ name }) => ({ name })),
    },
    status: {
      containerStatuses: statusEvidence(pod.status?.containerStatuses),
      initContainerStatuses: statusEvidence(pod.status?.initContainerStatuses),
      ephemeralContainerStatuses: statusEvidence(pod.status?.ephemeralContainerStatuses),
    },
  };
}

export async function podsHaveStopped(
  run: KubernetesCommand,
  pods: Resource[],
  nodes: NodeEvidence,
  missing: MissingInstances,
  verify: VerifyInstanceMissing,
) {
  for (const pod of pods) {
    if (podHasStopped(pod)) continue;
    await recordMissingInstance(run, pod, nodes, missing, verify);
    if (!podHasMissingInstance(pod, nodes, missing)) return false;
  }
  return true;
}

function statusEvidence(statuses: ContainerStatus[] | undefined) {
  return statuses?.map((status) => ({
    name: status.name,
    containerID: status.containerID,
    state: {
      terminated: {
        exitCode: status.state.terminated?.exitCode,
        finishedAt: status.state.terminated?.finishedAt,
        containerID: status.state.terminated?.containerID,
        reason: status.state.terminated?.reason,
      },
    },
  }));
}
