# Kubernetes shared storage

The `kubernetes-shared` backend adds provider-owned PVC subdirectories. Callers
and templates cannot choose a claim, physical path or sibling allocation.
It requires a qualified `shared-writer-readonly/v1` filesystem, ReadWriteMany,
a bound PVC and PV in the configured storage class, and PV reclaim policy
`Retain`. Local and hostPath volumes are rejected. RuntimeClass selection stays
unchanged. Shared storage uses cold launches; warm pools are unsupported.

Mount the PVC root into the trusted controller. Keep the database, canonical
input root and checkpoint archive on private controller storage outside workload
mounts. Never put PGlite on NFS. The controller copies verified canonical bytes
into private projection staging, syncs them, then publishes an execution directory
by rename. Workloads receive only `inputs/<workspace-id>/published` at
`/run/pocketcoder/inputs`, read-only, the same path as Docker. They cannot see staging, canonical bytes, allocation metadata or a
writable alias. Later execution directories do not replace earlier publications.
Names are metadata; UUIDs select directories and file names.

The publisher runs outside workload pods. The workload storage init container
only handles disposable emptyDir mounts. It never receives the shared PVC.
Workload containers drop all capabilities and receive no Kubernetes API token or
storage credential. ReadWriteMany describes attachment support; the read-only
mount and network boundary enforce input immutability.

## Network boundary

Untrusted workloads must not reach any storage data or management endpoint.
NFS AUTH_SYS lets a client claim another UID over ordinary TCP; no mount capability
is needed. A read-only mount alone is insufficient.

The first profile requires an IPv4 deployment with an enforced NetworkPolicy
implementation. Use a dedicated workload namespace. The policy named in
`networkPolicyName` must select every pod and isolate egress. This policy allows
everything except storage:

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: storage-isolation
spec:
  podSelector: {}
  policyTypes: [Egress]
  egress:
    - to:
        - ipBlock:
            cidr: 0.0.0.0/0
            except: [192.0.2.10/32]
```

Replace that documentation address with every actual storage endpoint. A
default-deny policy (`egress: []`) with narrower allow lists also qualifies. Nodes
and the trusted publisher must still reach storage. Before creating launch resources,
the controller reads every policy in the namespace. It rejects an egress rule
without destinations and an address block that contains a storage endpoint without
excluding it. Pod and namespace selectors reach pods. They are allowed only with
`"storageOutsidePodNetwork": true`, which asserts that no pod address is a storage
endpoint (managed or off-cluster storage). Leave it unset for storage that runs in
the cluster, such as an NFS server pod.
It also checks an NFS PV's server against the blocked endpoints. For CSI storage, qualification must
identify and isolate every endpoint used by that driver. An API object cannot prove
that the network plugin enforces the policy. Run the real qualification probe for
each installed driver, network plugin, image and storage configuration. Deny admission
if that configuration has not been qualified. Changes to those identities require
new qualification. DNS-only storage endpoints and IPv6 profiles are unsupported.

## Deployment settings and bounds

Select `POCKETCODER_STORAGE_BACKEND=kubernetes-shared`, configure
`POCKETCODER_CHECKPOINT_DIR`, and set `POCKETCODER_KUBERNETES_SHARED_STORAGE` to JSON.
With `POCKETCODER_STORAGE_BACKEND=controller-archive`, the claim carries only
immutable inputs; workspace storage stays disposable emptyDir with archived checkpoints.
This is a bounded **test fixture**, not a production default:

```json
{
  "root": "/shared",
  "claimName": "shared",
  "volumeName": "qualified-shared-pv",
  "storageClassName": "qualified-nfs",
  "networkPolicyName": "storage-isolation",
  "storageCidrs": ["192.0.2.10/32"],
  "profile": "shared-writer-readonly/v1",
  "maxBytes": 16777216,
  "maxFiles": 64
}
```

`maxBytes` and `maxFiles` bound combined output allocation reservations and copied
input payloads, including abandoned private copies. Published manifest count is
also bounded by `maxFiles`. Provision physical storage and metadata headroom for
the declared limits. Incomplete metadata on a published allocation still fences
admission. An incomplete private staging directory has never been mounted and does
not reserve output capacity. Retrying or cleaning up its known allocation reclaims
the directory. Acknowledged allocations preserve their identity.

These are admission and extraction bounds, not per-directory writable filesystem
quotas. A deployment that needs write quotas must enforce them in its storage
provider. Workload writes can exhaust backing storage; failed writes/publication
must remain visible, and must not release owned capacity. The qualification fixture
physically caps the whole export at 64 MiB and does not claim durable backing beyond
its test lifetime. Production requires a durable qualified shared filesystem.

The controller checks this storage at startup and every 15 seconds and reports it
as the `shared-storage` readiness check (see [deployment](deployment.md)). Launches
refused by the profile or by unusable storage fail before anything reaches the
cluster, with an error naming the cause, such as an NFS server outside
`storageCidrs` or `ESTALE` after the NFS server was replaced. A stale mount needs a
controller restart to remount.

Use one `KubernetesSharedStorage` instance under the controller's existing single
coordinator lease. Pass it to the runtime driver and the storage owner. Its queue
serializes allocation and publication admission. Multiple independent publishers
against one root are unsupported.

## Publication and retained output owners

After the input store freezes and pins an ordered manifest, the execution owner
calls the Kubernetes driver's `publishInputs`. It copies from the canonical root in
`POCKETCODER_INPUT_STORAGE` into `/shared/inputs/<workspace-id>/published/<manifest-id>`.
Dispatch waits for that promise. Its mount is stable across late publications and
provider recreation. The workload path is `/run/pocketcoder/inputs/<manifest-id>/<file-id>`.
Finalization calls `releaseInputProjection`, which leaves a tombstone so a delayed
publisher cannot recreate released inputs. The manifest is `manifest.json`.
Missing or corrupt bytes fail publication. Canonical loss requires new staging refs.

Finite output owners allocate declared mounts with `retainForExtraction: true`.
Deleting the Job or pod leaves those bytes and their reservations owned. The trusted
finalizer stops all writers, extracts bounded regular files, commits its result or
explicit loss outcome, then calls `completeExtraction(ref)`. Only afterward may
cleanup call `deleteStorage(ref)`. A failed deletion leaves capacity charged and
can be retried. Pod deletion and emptyDir cleanup never stand in for extraction.

Existing checkpoint mounts omit that output hold. Shared checkpoint/restore keeps
the controller archive protocol; physical allocation removal must succeed before
its database row becomes deleted. Checkpoints never include immutable input roots.

## Installed workload evidence

Service workloads on Kubernetes report the same producer evidence as Docker.
Launch waits until the workspace container runs. Inspection checks that the pod
uses the pinned image digest with a read-only root, no privilege escalation and all
capabilities dropped. It also checks that the pod starts the image-owned runtime
command through the image entrypoint, and that inputs are mounted read-only from the
claim. Short-lived probe pods from the same image read `/opt/pocketcoder/workload.json`
and measure its artifacts. The controller therefore needs `create` on `pods` and
`get` on `pods/log`. Unlike Docker, live artifacts are not measured again inside the
running container: the image digest and the read-only root keep them equal to the
probed image. Legacy attachment relay stays rejected.

## Qualification

Run `bun run example:e2e:kubernetes-shared-storage` or
`bun run example:e2e:kubernetes-launch --shared-storage` with Docker, Kind and kubectl.
The command creates and removes its own two-node cluster, installs the pinned Calico
network plugin, and uses a pinned NFS-Ganesha image outside workload pods. The probe
uses a namespace-scoped, expiring controller credential outside workload mounts.
It checks actual NFS mounts, late publication, denied mutation, isolated sibling
allocations, publisher restart, cross-node recreation and bytes after pod deletion.
It also checks unsupported storage rejection and measured 1/5/20 allocation attempts.
Image/config digests and storage identities are printed with the results.
