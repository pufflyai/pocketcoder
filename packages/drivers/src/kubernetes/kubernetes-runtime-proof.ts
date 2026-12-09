import { isDeepStrictEqual } from "node:util";
import { hasNoPodAdmission } from "./kubernetes-empty-evidence";
import { EVIDENCE_FINALIZER, podHasStopped } from "./kubernetes-evidence";
import type { Resource } from "./kubernetes-evidence-types";
import { matchingGceDeletion } from "./kubernetes-provider-deletion";

// A provider name can be reused. Only its immutable admission identity can bind a saved exit proof.
export function hasMatchingKubernetesTermination(
  ref: { jobUid?: string; neverAdmitted?: { inputUid: string; workspaceId: string; templateDigest: string } },
  proof: Record<string, unknown>,
) {
  if (!ref.jobUid) return Boolean(ref.neverAdmitted && isDeepStrictEqual(ref.neverAdmitted, proof.neverAdmitted));
  const job = proof.job as Resource | undefined;
  if (job?.metadata?.uid !== ref.jobUid || !Array.isArray(proof.pods)) return false;
  const pods = proof.pods as Resource[];
  if (!pods.length) return hasNoPodAdmission(job, EVIDENCE_FINALIZER);
  const receipts = Array.isArray(proof.providerDeletions) ? proof.providerDeletions : [];
  const nodes = proof.nodes as Record<string, unknown> | undefined;
  return pods.every(
    (pod) =>
      Boolean(
        pod.metadata?.uid &&
          pod.metadata.ownerReferences?.some(
            (owner) => owner.kind === "Job" && owner.controller && owner.uid === ref.jobUid,
          ),
      ) &&
      (podHasStopped(pod) || Boolean(matchingGceDeletion(job, pod, nodes, receipts))),
  );
}
