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

This is the qualified candidate from PC-200, not yet the supported PocketCoder
install. PC-207 turns it into the supported deployment.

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
- `vm.nr_hugepages=2048` (4 GiB of 2 MiB pages), about 12 GiB of RAM in
  total and 20 GiB of free disk. The orchestrator's `preflight` step checks these.
- The same CPU family on every worker. A snapshot made on one CPU model may not
  resume on another.

All workers must reach the control node on ports 6379 (Redis), 9000
(ClickHouse), 9100 (S3) and 20006 (Vector), and the control node must reach
each worker on port 5008. Allow these ports only between cluster nodes. The
orchestrator blocks every private address from inside a sandbox, so sandboxes
cannot reach these stores.

## Install

1. Create the VMs on one private network with a firewall that allows traffic
   only between them. Do not give them public addresses.

2. On each worker, reserve hugepages:

   ```sh
   echo vm.nr_hugepages=2048 | sudo tee /etc/sysctl.d/90-e2b.conf
   sudo sysctl -p /etc/sysctl.d/90-e2b.conf
   ```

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

The DaemonSet uses `OnDelete` updates. After changing `orchestrator.yaml`,
delete the orchestrator pods yourself. If the control pod is not Ready, a
changed StatefulSet does not replace it; delete `e2b-control-0` as well.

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
- PocketCoder's agent listener must be reachable from the sandboxes. Set
  `ALLOW_SANDBOX_INTERNAL_CIDRS` on the orchestrator to that address only. See
  [E2B workspaces](../../docs/e2b-rivet.md).
- DigitalOcean worker sizes were not checked: no DigitalOcean access was
  available. DigitalOcean does not document nested virtualization for Droplets,
  and the current pilot's largest node (`s-4vcpu-8gb`) is below the 12 GiB a
  worker needs.
