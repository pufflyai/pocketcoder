# Self-hosted E2B on several Kubernetes workers

This folder runs one self-hosted E2B installation across one control node and
one or more KVM workers. A sandbox that was paused on one worker can resume on
another worker after the first one is gone.

Upstream E2B does not publish a multi-node install. Its
[Embed](https://github.com/e2b-dev/runtime/tree/3c96ba984/embed) recipe runs on
one machine. These manifests split Embed's Kubernetes StatefulSet in two:

- `control.yaml` runs Postgres, Redis, ClickHouse, Vector, the E2B API, the
  client proxy and an S3-compatible store (SeaweedFS) on the control node.
- `orchestrator.yaml` runs Embed's host preparation and orchestrator as a
  DaemonSet on every node labelled `e2b.dev/role=worker`.

The API finds workers with its own Kubernetes discovery
(`SERVICE_DISCOVERY_PROVIDER=kubernetes`). It lists Running orchestrator pods
and dials each node's IP on port 5008. Snapshots and templates go to the shared
S3 store, so every worker can read them. Each change from upstream is marked
with a `PocketCoder:` comment.

This is the supported reference install for PocketCoder on E2B (PC-207). The
controller runs in the same cluster; see
[PocketCoder in the same cluster](#pocketcoder-in-the-same-cluster).

## Versions

All image pins are copied from Embed at `3c96ba984` (`kustomization.yaml`):

- E2B API, client proxy and migrators `v0.30.0`
- Orchestrator `v0.30.202611112209-a4981d7dc00`, envd `v0.10.0`
- Firecracker `v1.17-0.4.1`, guest kernel `vmlinux-6.1.177_5008931`
- Embed tools, seed and SDK images `v0.30.202611111922-12a3f24bd8a`
- k3s `v1.36.4+k3s1`, SeaweedFS `4.56`

## Hosts

Tested on GCE in `europe-west1-b`, with Ubuntu 24.04 (kernel `7.0.0-1018-gcp`)
and 100 GB `pd-balanced` disks:

| Role | Machine | Notes |
| --- | --- | --- |
| Control | `n2-standard-4` (4 vCPU, 16 GiB) | No KVM needed. |
| Worker | `n2-standard-8` (8 vCPU, 32 GiB) | `--enable-nested-virtualization --min-cpu-platform "Intel Ice Lake"` |

Each worker needs:

- x86_64 with `/dev/kvm` and `/dev/net/tun`, cgroup v2 and the `nbd` module.
- `vm.nr_hugepages=8192` (16 GiB of 2 MiB pages), about 24 GiB of RAM in
  total and 20 GiB of free disk. The orchestrator's `preflight` step checks these.
  The pool holds the memory of every VM on the worker; see [VM size](#vm-size).
- The same CPU family on every worker. A snapshot made on one CPU model may not
  resume on another.

All workers must reach the control node on ports 6379 (Redis), 9000
(ClickHouse), 9100 (S3) and 20006 (Vector), and the control node must reach
each worker on port 5008. Allow these ports only between cluster nodes. The
orchestrator blocks every private address from inside a sandbox, so sandboxes
cannot reach these stores.

## Install

For the combined PocketCoder, Rivet and E2B chart, follow the
[single Helm install](../../docs/deployment.md#install-the-controller-rivet-and-e2b-together).
Prepare the nodes and Secrets below, then install the chart. The chart owns
the E2B manifests and copies the seeded team key into the controller Secret.

1. Create the VMs on one private network with a firewall that allows traffic
   only between them. Do not give them public addresses.

2. On each worker, reserve hugepages before k3s starts, so the node reports them:

   ```sh
   echo vm.nr_hugepages=8192 | sudo tee /etc/sysctl.d/90-e2b.conf
   sudo sysctl -p /etc/sysctl.d/90-e2b.conf
   grep HugePages_Total /proc/meminfo   # must say 8192
   ```

   If the host already loads `nbd`, configure `nbds_max=64` before starting
   the orchestrator. On a fresh worker, load it with `sudo modprobe nbd
   nbds_max=64`. See [kernel and worker checks](#hosts).

3. Install the k3s server on the control node. Replace the IP with its private IP:

   ```sh
   curl -sfL https://get.k3s.io | sudo INSTALL_K3S_VERSION=v1.36.4+k3s1 \
     INSTALL_K3S_EXEC="server --node-ip <control IP> --disable traefik --disable servicelb \
     --node-label e2b.dev/role=control --write-kubeconfig-mode 600" sh -
   ```

4. Copy `/var/lib/rancher/k3s/server/node-token` to a 0600 file on each worker,
   then join it:

   ```sh
   curl -sfL https://get.k3s.io | sudo INSTALL_K3S_VERSION=v1.36.4+k3s1 \
     K3S_URL=https://<control IP>:6443 K3S_TOKEN_FILE=/etc/rancher/k3s/join-token \
     INSTALL_K3S_EXEC="agent --node-name <worker name> --node-ip <worker IP> \
     --node-label e2b.dev/role=worker" sh -
   ```

5. Replace `REPLACE_CONTROL_IP` in `kustomization.yaml` with the control node's
   private IP.

6. On the control node, create the API and storage Secrets once. The values are
   generated on the node and never printed:

   ```sh
   sudo install -d -m 700 /var/lib/e2b/data /var/lib/e2b/data/seed-state
   sudo k3s kubectl apply -f namespace.yaml
   umask 077; d=$(mktemp -d); hex() { openssl rand -hex "$1"; }
   printf 'ADMIN_TOKEN=%s\nSANDBOX_ACCESS_TOKEN_HASH_SEED=%s\n' "$(hex 32)" "$(hex 32)" > "$d/api.env"
   ak="e2b$(hex 8)"; sk="$(hex 32)"
   printf '%s' "$ak" > "$d/AWS_ACCESS_KEY_ID"; printf '%s' "$sk" > "$d/AWS_SECRET_ACCESS_KEY"
   printf '{"identities":[{"name":"e2b","credentials":[{"accessKey":"%s","secretKey":"%s"}],"actions":["Admin","Read","Write","List","Tagging"]}]}\n' "$ak" "$sk" > "$d/s3.json"
   sudo k3s kubectl -n e2b create secret generic e2b-api --from-env-file="$d/api.env"
   sudo k3s kubectl -n e2b create secret generic e2b-storage \
     --from-file="$d/AWS_ACCESS_KEY_ID" --from-file="$d/AWS_SECRET_ACCESS_KEY" --from-file="$d/s3.json"
   rm -rf "$d"
   ```

7. Apply the manifests:

   ```sh
   sudo k3s kubectl apply -k deploy/e2b-kubernetes
   ```

The control pod builds the `base` template once, after the first worker
registers. It then writes the team key and SDK settings to
`/var/lib/e2b/data/seed-state/sdk.env` (mode 0600) on the control node. The
API listens on `<control IP>:3000` and the client proxy on `<control IP>:3002`.

A finished DaemonSet rollout does not mean every worker has registered. Before
admitting traffic, and again after a worker joins, check that the expected
number of workers is ready and that each one creates a sandbox and runs a
command. `proof` is the helper from [Cross-worker proof](#cross-worker-proof):

```sh
proof ready 2   # one "worker-ready" line per worker; exits nonzero otherwise
```

On 2026-12-04, right after worker B joined again, `proof ready 2` booted a
sandbox on each worker and ran its first command 283 ms (A) and 866 ms (B)
after the create call.

The DaemonSet uses `OnDelete` updates. After changing `orchestrator.yaml`,
delete the orchestrator pods yourself. If the control pod is not Ready, a
changed StatefulSet does not replace it; delete `e2b-control-0` as well.

## VM size

Three settings limit the size of a VM. Change them together.

| Setting | Where | Default here |
| --- | --- | --- |
| Hugepage pool per worker | `vm.nr_hugepages` on the worker, `HUGEPAGES` and `hugepages-2Mi` in `orchestrator.yaml` | 8192 pages (16 GiB) |
| Largest VM memory and vCPUs | `MAX_RAM_MB`, `MAX_VCPU` in the `e2b-limits` ConfigMap (`kustomization.yaml`) | 16384 MiB, 8 |
| VM disk | `DISK_MB`, `MAX_DISK_SIZE_MB` in `e2b-limits` | 40 GiB plus the image, 50 GiB at most |

- **Memory.** A PocketCoder VM gets its workload's memory limit plus 1 GiB, plus
  its engine's memory for a [CI job with a container engine](../../docs/e2b-rivet.md#a-container-engine-for-ci-jobs).
  All VMs on a worker share its pool, and the orchestrator cannot map more than
  its `hugepages-2Mi` limit. A VM that does not fit fails with `cannot map ...
  MiB of guest memory: its memory pool is too small`. Leave about 8 GiB of the
  worker's RAM outside the pool for the host, k3s and the orchestrator.
- **Disk.** E2B fixes a VM's disk when it builds the VM image: `DISK_MB` plus
  the image. Every VM of the team gets that size, so `DISK_MB` must hold the
  largest checkout, its job outputs and, for a CI job with a container engine,
  the images and volumes its tests create. A build larger than
  `MAX_DISK_SIZE_MB` fails. The pinned E2B release ignores a build's own
  free-disk request, so a template cannot ask for more. Rebuild templates
  (`template:e2b`) after a change; existing builds keep their old disk.
- **Template storage.** Each build keeps its disk and memory snapshot in the
  control node's object store (`/var/lib/e2b/data/seaweedfs`). A 12 GiB VM with
  a 43 GiB disk took about 5 GB. Deleting a template through the E2B API does
  not free that space in the pinned release, so size the control disk for the
  builds you keep. When it is full, builds fail with `No writable volumes`.
- **Team limits.** E2B keeps them in three tables: `tiers`, `default_limits`
  and `project_limits`. A team's own row in `project_limits` wins; a team without
  one uses `default_limits`. The control pod's `limits` step sets all three from
  `e2b-limits` on every start.

To change the pool on a running cluster, do one worker at a time while no VM
runs on it:

```sh
sudo sed -i 's/^vm.nr_hugepages=.*/vm.nr_hugepages=8192/' /etc/sysctl.d/90-e2b.conf
sync; echo 3 | sudo tee /proc/sys/vm/drop_caches; echo 1 | sudo tee /proc/sys/vm/compact_memory
sudo sysctl -w vm.nr_hugepages=8192
sudo systemctl restart k3s-agent          # the node now reports hugepages-2Mi: 16Gi
```

Then apply `orchestrator.yaml` and delete the worker's orchestrator pod. Change
the pool and the manifest together: the orchestrator's `host-setup` step writes
`HUGEPAGES` back to the worker's sysctl file.

On 2026-12-05, the GCE workers (`n2-standard-8`, 32 GiB) ran with a 16 GiB pool
and a 40 GiB `DISK_MB`: a 12 GiB VM booted with a 43 GiB disk. With the old 4 GiB
pool, an 8 GiB VM failed with `memory pool is too small`.

## Cross-worker proof

`cross-worker-proof.ts` runs on the control node in the stack's SDK image.
Node 22 runs it directly. It drains the other workers so the sandbox boots on
the chosen one, writes 8 MiB of random data, records the file hashes and pauses
the sandbox. `resume` reconnects and compares the hashes.

```sh
s=$(mktemp -d /dev/shm/e2b.XXXXXX)
sudo k3s kubectl -n e2b get secret e2b-api -o jsonpath='{.data.ADMIN_TOKEN}' | base64 -d > "$s/admin-token"
proof() {
  sudo k3s ctr run --rm --net-host \
    --env E2B_API_URL=http://127.0.0.1:3000 --env E2B_SANDBOX_URL=http://127.0.0.1:3002 \
    --mount type=bind,src=/var/lib/e2b/data/seed-state,dst=/run/e2b,options=rbind:ro \
    --mount type=bind,src="$s",dst=/secrets,options=rbind:ro \
    --mount type=bind,src="$PWD",dst=/app/proof,options=rbind:ro \
    --mount type=bind,src=/tmp,dst=/evidence,options=rbind:rw \
    us-docker.pkg.dev/e2b-artifacts/embed/node-e2b:v0.30.202611111922-12a3f24bd8a \
    "proof-$RANDOM" node /app/proof/cross-worker-proof.ts "$@"
}
proof boot <worker A>   # then wait for "snapshot finished uploading" in worker A's orchestrator log
# stop worker A's VM
proof resume            # lands on worker B; hashes must match
proof kill; rm -rf "$s"
```

## Results

Run on 2026-12-03 with the versions above:

| Check | Result |
| --- | --- |
| Boot on worker A, pause, stop A's VM, resume | Resumed on worker B in 1.6 s. Both file hashes matched. |
| Boot on worker B, pause, stop B's VM, resume | Resumed on worker A in 1.5 s. Both file hashes matched. |
| Restart the control pod while a sandbox runs on B | The sandbox stayed reachable with the same hashes. The `base` template was not rebuilt. |
| One worker (the other VM stopped) | Boot, pause and resume on the same worker in 0.2 s; hashes matched. |
| Restart the stopped worker's VM | It registered again as `ready` within two minutes. |
| PocketCoder session on worker B; stop B and delete its Node | The next turn ran on worker A with the completed history and the saved files. |

After a worker's VM stops, the E2B API marks it `unhealthy` within seconds,
while Kubernetes still reports the node Ready. Once the control pod restarts,
the API drops the lost worker entirely.

## Losing a worker

A paused sandbox resumes on another worker by itself. A running sandbox does
not: E2B keeps reporting it as `running` while its worker is down, and both
connect and kill fail. E2B's Kubernetes discovery keeps every orchestrator pod
whose phase is `Running`, and the pod on a dead node keeps that phase. Delete the
dead worker's Node:

```sh
sudo k3s kubectl delete node <worker>
```

E2B then drops the worker within a minute. Its paused sandboxes return as
`paused`, and its other sandboxes disappear. A restarted worker joins again by
itself. PocketCoder sessions continue on another worker from their last saved
turn; `bun run example:e2e:e2b-recovery-points --worker-loss` checks this.

## PocketCoder in the same cluster

The Helm chart (`deploy/helm/pocketcoder`) runs the PocketCoder controller in
this cluster with `driver: e2b`. Workspaces then run as VMs on the workers, and
only the controller holds the E2B team key.

VMs are outside the cluster network, so they cannot use cluster DNS. Their
worker still routes Service IPs, so the agent Service gets one fixed address
from the Service range (`10.43.0.0/16` on k3s). `kustomization.yaml` allows
sandboxes to reach `10.43.200.81/32` and no other private address. Do not
allow a node address instead: that would also expose the node's other ports,
such as Redis on the control node. If the model gateway the agents use is on a
private address, add that address (/32) to `ALLOW_SANDBOX_INTERNAL_CIDRS` too.

The controller sees VM traffic from the worker's own pod-network address: each
worker masquerades it to the first two addresses of its pod CIDR. List those in
`e2b.workerCidrs` so the network policy admits only the workers:

```sh
sudo k3s kubectl get nodes -l e2b.dev/role=worker \
  -o jsonpath='{range .items[*]}{.spec.podCIDR}{"\n"}{end}'   # 10.42.3.0/24 -> 10.42.3.0/31
```

A worker whose Node was deleted gets a new pod CIDR when it joins again. Update
`e2b.workerCidrs` with `helm upgrade` after a worker joins or leaves.

Install on the control node:

1. Store the team key from `sdk.env` as a Secret, without printing it:

   ```sh
   sudo k3s kubectl create namespace pocketcoder
   sudo sh -c '. /var/lib/e2b/data/seed-state/sdk.env; printf %s "$E2B_API_KEY"' > /dev/shm/team-api-key
   sudo k3s kubectl -n pocketcoder create secret generic e2b-team --from-file=team-api-key=/dev/shm/team-api-key
   sudo rm /dev/shm/team-api-key
   ```

2. Create the controller keys Secret (`auth-pepper`, `secret-key`) as in
   [Deploy on Kubernetes](../../docs/deployment.md#helm-chart), and any
   Secret the principal file's issuers read their token from.

3. Write the values. Keep input storage under `/var/lib/pocketcoder/data`, the
   controller's retained volume:

   ```yaml
   image: { repository: <controller image>, digest: sha256:<digest> }
   store: { kind: pglite }          # or postgres with store.database.urlSecret
   keys: { secretName: pocketcoder-keys }
   driver: e2b
   e2b:
     apiUrl: http://<control IP>:3000
     sandboxUrl: http://<control IP>:3002
     namespace: pocketcoder-prod
     apiKeySecret: { name: e2b-team }
     agentClusterIP: 10.43.200.81
     workerCidrs: [10.42.3.0/31, 10.42.5.0/31]
     workloadLimits: { ... }        # docs/e2b-rivet.md
     inputStorage: { root: /var/lib/pocketcoder/data/inputs, ... }   # docs/input-storage.md
   templates: { configMap: pocketcoder-templates }
   principals: { config: { ... } }  # docs/managed-consumers.md
   nodeSelector: { e2b.dev/role: control }
   networkPolicy: { enabled: true }
   ```

4. Install and wait for the controller:

   ```sh
   helm install pc deploy/helm/pocketcoder -n pocketcoder -f values.yaml --wait
   ```

`nodeSelector` keeps the controller off the KVM workers, so a lost worker does
not take the controller with it. With PGlite and `local-path` storage, the
controller's state lives on the control node's disk, like E2B's own stores.
Back it up with the control node, or use PostgreSQL.

`bun run example:e2e:e2b-helm` installs the chart this way from a test host
with `kubectl` and `helm`. It runs two sessions, checks that their VMs are on
two workers and that a VM reaches only the agent port, waits while the operator
takes one worker offline, then checks that the session continues with its
history, files and attachment. Finally it recreates the controller pod and
checks the session again.

Result on 2026-12-04 with the versions above, the PC-204 Rivet image and
controller image `sha256:e0d201c2...`, chart and check at `7b41650`:

| Check | Result |
| --- | --- |
| Install | `helm install --wait` with PGlite on the control node; `/readyz` 200; both workers `ready` in E2B. |
| Placement | Alice's VM on worker B, Bob's VM on worker A. |
| Isolation from a VM | Agent Service answered (404 for `/`). E2B API and the controller pod IP timed out. |
| Worker B stopped and its Node deleted | Alice's next turn ran on a new VM on worker A with her history, her saved file and her attachment. |
| Controller pod deleted | The new pod started on the retained volume with all 5 requests of Alice's history and ran a new turn. |

Worker B joined again with a new pod CIDR (`10.42.5.0/24` became
`10.42.6.0/24`), so `e2b.workerCidrs` had to change before the next install.

## Known gaps

- Nothing deletes a dead worker's Node automatically. Until an operator or a
  cloud node controller does, the worker's running sandboxes look alive.
- `pause` returns before the snapshot upload finishes. The upload took about
  1.4 s for this sandbox. If the worker is lost in that window, the snapshot is
  lost. There is no API signal for a finished upload; the orchestrator logs
  `snapshot finished uploading successfully`.
- Redis has no password. The pinned orchestrator refuses a Redis password
  without TLS. ClickHouse keeps Embed's fixed credentials and listens on the
  node network. Only cluster nodes may reach either one.
- Everything on the control node is a single point of failure, and its state
  lives on host paths under `/var/lib/e2b/data`. Back it up or move it to
  managed services before production use.
- The network policy names workers by pod CIDR, so it must be updated when a
  worker joins again or a new worker is added.
- DigitalOcean worker sizes were not checked: no DigitalOcean access was
  available. DigitalOcean does not document nested virtualization for Droplets,
  and the current pilot's largest node (`s-4vcpu-8gb`) is below the 24 GiB a
  worker needs.
