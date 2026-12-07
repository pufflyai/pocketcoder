import type { Resource } from "./kubernetes-evidence-types";
import type { KubernetesCommand } from "./kubernetes-identity";

type NodeIdentity = Pick<Resource, "metadata" | "spec">;
type MissingInstance = { nodeUid: string; providerID: string };
export type NodeEvidence = Record<string, NodeIdentity | null>;
export type MissingInstances = Record<string, MissingInstance | null>;
export type VerifyInstanceMissing = (providerID: string) => Promise<boolean>;

export const TERMINATION_NODE_ANNOTATION = "pocketcoder.dev/termination-node";
const gceId = /^gce:\/\/([a-z0-9-]+)\/([a-z0-9-]+)\/([a-z0-9-]+)$/;
const metadataToken = "/computeMetadata/v1/instance/service-accounts/default/token";

export function capturedNodeIdentity(pod: Resource) {
  const cached = pod.metadata.annotations?.[TERMINATION_NODE_ANNOTATION];
  if (!cached) return null;
  const node = JSON.parse(cached) as NodeIdentity;
  if (!node.metadata?.uid || !node.spec?.providerID) return null;
  return { metadata: { uid: node.metadata.uid }, spec: { providerID: node.spec.providerID } };
}

export async function gceInstanceMissing(providerID: string, request: typeof fetch = fetch) {
  const instance = gceId.exec(providerID);
  if (!instance) return false;
  const [, project, zone, name] = instance;
  const tokenFrom = (host: string) =>
    request(`http://${host}${metadataToken}`, {
      headers: { "Metadata-Flavor": "Google" },
      redirect: "error",
      signal: AbortSignal.timeout(2000),
    });
  // GKE NetworkPolicy can expose the Workload Identity endpoint by address only.
  const metadata = await tokenFrom("169.254.169.252:988").catch(() => tokenFrom("metadata.google.internal"));
  if (!metadata.ok)
    throw new Error(`Compute Engine termination verification could not get a token (HTTP ${metadata.status})`);
  const { access_token } = (await metadata.json()) as { access_token?: string };
  if (!access_token) throw new Error("Compute Engine termination verification received no access token");
  const response = await request(
    `https://compute.googleapis.com/compute/v1/projects/${project}/zones/${zone}/instances/${name}`,
    { headers: { Authorization: `Bearer ${access_token}` }, redirect: "error", signal: AbortSignal.timeout(5000) },
  );
  if (response.ok) return false;
  if (response.status !== 404)
    throw new Error(`Compute Engine termination verification failed (HTTP ${response.status})`);
  const body = (await response.json()) as { error?: { errors?: { reason?: string }[] } };
  return body.error?.errors?.some(({ reason }) => reason === "notFound") === true;
}

export async function recordMissingInstance(
  run: KubernetesCommand,
  pod: Resource,
  nodes: NodeEvidence,
  missing: MissingInstances,
  verify: VerifyInstanceMissing,
) {
  const name = pod.spec.nodeName;
  if (!name || !pod.metadata.deletionTimestamp || Object.hasOwn(missing, name)) return;
  const node = Object.hasOwn(nodes, name) ? nodes[name] : null;
  const providerID = node?.spec.providerID;
  const nodeUid = node?.metadata.uid;
  if (!providerID || !nodeUid || gceId.exec(providerID)?.[3] !== name) return;
  const cached = capturedNodeIdentity(pod);
  if (cached?.metadata.uid !== nodeUid || cached.spec.providerID !== providerID) return;

  const current = await run(["get", "node", name, "--ignore-not-found", "-o", "json"]);
  // A missing Node object alone cannot prove that the VM has stopped.
  missing[name] = !current && (await verify(providerID)) ? { nodeUid, providerID } : null;
}

export function podHasMissingInstance(pod: Resource, nodes: NodeEvidence, missing: MissingInstances) {
  const name = pod.spec.nodeName;
  if (!name || !pod.metadata.deletionTimestamp || !Object.hasOwn(missing, name) || !Object.hasOwn(nodes, name))
    return false;
  const node = nodes[name];
  const proof = missing[name];
  const cached = capturedNodeIdentity(pod);
  return Boolean(
    node?.metadata.uid &&
      cached?.metadata.uid === node.metadata.uid &&
      cached.spec.providerID === node.spec.providerID &&
      proof?.nodeUid === node.metadata.uid &&
      proof.providerID === node.spec.providerID &&
      gceId.exec(proof.providerID)?.[3] === name,
  );
}
