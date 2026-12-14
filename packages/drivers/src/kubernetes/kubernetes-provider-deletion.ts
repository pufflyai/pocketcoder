import { readFileSync } from "node:fs";
import type { Resource } from "./kubernetes-evidence-types";
import type { KubernetesCommand } from "./kubernetes-identity";

type GceDeletionReceipt = {
  namespace: string;
  jobUid: string;
  podUid: string;
  nodeUid: string;
  providerId: string;
  operation: {
    name: string;
    targetId: string;
    targetLink: string;
    operationType: string;
    status: string;
    insertTime: string;
    endTime: string;
    error?: unknown;
    httpErrorStatusCode?: number;
  };
};

// Only the controller operator supplies this file. Workspace inputs and Pod
// annotations cannot authorize provider deletion.
export function readGceDeletionReceipts(path: string | undefined): readonly unknown[] {
  if (!path) return [];
  const receipts: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(receipts)) throw new Error("GCE deletion receipts must be a JSON array");
  return receipts;
}

function receiptMatches(
  job: Resource,
  pod: Resource,
  node: Resource | undefined,
  value: unknown,
): value is GceDeletionReceipt {
  const receipt = value as Partial<GceDeletionReceipt> | null;
  const providerId = node?.spec?.providerID;
  const provider = providerId && /^gce:\/\/([a-z0-9-]+)\/([a-z0-9-]+)\/([a-z0-9-]+)$/.exec(providerId);
  if (
    !receipt ||
    !job.metadata.namespace ||
    !job.metadata.uid ||
    !pod.metadata.uid ||
    !node?.metadata?.uid ||
    !provider ||
    provider[3] !== pod.spec.nodeName ||
    !job.spec.suspend ||
    (job.status?.active ?? 0) !== 0 ||
    pod.status?.phase !== "Failed" ||
    pod.metadata.namespace !== job.metadata.namespace ||
    !pod.metadata.ownerReferences?.some(
      ({ uid, kind, controller }) => uid === job.metadata.uid && kind === "Job" && controller,
    ) ||
    receipt.namespace !== job.metadata.namespace ||
    receipt.jobUid !== job.metadata.uid ||
    receipt.podUid !== pod.metadata.uid ||
    receipt.nodeUid !== node.metadata.uid ||
    receipt.providerId !== providerId
  )
    return false;

  const instance = node.metadata.annotations?.[GCE_INSTANCE_ID];
  const operation = receipt.operation;
  const target = `https://www.googleapis.com/compute/v1/projects/${provider[1]}/zones/${provider[2]}/instances/${provider[3]}`;
  const boundAt = Date.parse(pod.status.startTime ?? pod.metadata.creationTimestamp ?? "");
  const startedAt = Date.parse(operation?.insertTime ?? "");
  const finishedAt = Date.parse(operation?.endTime ?? "");
  return Boolean(
    typeof operation?.name === "string" &&
      operation.name &&
      typeof operation.targetId === "string" &&
      /^\d+$/.test(operation.targetId) &&
      (instance === undefined || operation.targetId === instance) &&
      operation.targetLink === target &&
      operation.operationType === "delete" &&
      operation.status === "DONE" &&
      !operation.error &&
      !operation.httpErrorStatusCode &&
      startedAt >= boundAt &&
      finishedAt >= startedAt &&
      finishedAt <= Date.now(),
  );
}

export function matchingGceDeletion(
  job: Resource,
  pod: Resource,
  nodes: Record<string, unknown> | undefined,
  receipts: readonly unknown[],
) {
  const node = nodes?.[pod.spec.nodeName ?? ""] as Resource | undefined;
  const receipt = receipts.find((value) => receiptMatches(job, pod, node, value));
  if (!receipt) return undefined;
  const { namespace, jobUid, podUid, nodeUid, providerId, operation } = receipt;
  const { name, targetId, targetLink, operationType, status, insertTime, endTime } = operation;
  return {
    namespace,
    jobUid,
    podUid,
    nodeUid,
    providerId,
    operation: {
      name,
      targetId,
      targetLink,
      operationType,
      status,
      insertTime,
      endTime,
    },
  };
}

export const GCE_INSTANCE_ID = "container.googleapis.com/instance_id";

export interface GceDeletionSource {
  receipts: readonly unknown[];
  lookup?: (providerId: string) => Promise<readonly unknown[]>;
}

// Cleanup polls Pod status every 100 ms. Refresh provider operations on the
// next scheduler attempt, not on every poll within a single capture.
export function perCapture({ receipts, lookup }: GceDeletionSource) {
  const cache = new Map<string, readonly unknown[]>();
  if (!lookup) return { receipts };
  return {
    receipts,
    async lookup(providerId: string) {
      const operations = cache.get(providerId) ?? (await lookup(providerId));
      cache.set(providerId, operations);
      return operations;
    },
  };
}

export async function confirmGceDeletions(
  run: KubernetesCommand,
  job: Resource,
  pods: Resource[],
  nodes: Record<string, unknown>,
  { receipts, lookup }: GceDeletionSource,
) {
  const matches = [];
  const absentNodes = new Set<string>();
  for (const pod of pods) {
    let receipt = matchingGceDeletion(job, pod, nodes, receipts);
    const nodeName = pod.spec.nodeName;
    if (!nodeName) return null;
    const node = nodes[nodeName] as Resource | undefined;
    const providerId = node?.spec.providerID;
    const instance = node?.metadata.annotations?.[GCE_INSTANCE_ID];
    if (
      !receipt &&
      !(
        instance &&
        lookup &&
        providerId &&
        job.spec.suspend &&
        pod.metadata.deletionTimestamp &&
        pod.status?.phase === "Failed"
      )
    )
      return null;
    if (!absentNodes.has(nodeName)) {
      if (await run(["get", "node", nodeName, "--ignore-not-found", "-o", "json"])) return null;
      absentNodes.add(nodeName);
    }
    if (!receipt && lookup && providerId) {
      // Only a provider operation can replace missing container exits. Reuse the
      // same identity and time checks for live and operator-supplied receipts.
      const operations = await lookup(providerId);
      receipt = matchingGceDeletion(
        job,
        pod,
        nodes,
        operations
          .filter((op) => (op as { targetId?: string } | null)?.targetId === instance)
          .map((operation) => ({
            namespace: job.metadata.namespace,
            jobUid: job.metadata.uid,
            podUid: pod.metadata.uid,
            nodeUid: node?.metadata.uid,
            providerId,
            operation,
          })),
      );
    }
    if (!receipt) return null;
    matches.push(receipt);
  }
  return matches;
}
