# Standalone Rivet Engine

Lightweight workspaces run as Rivet actors. The Rivet Engine is the control plane:
it places actors on worker nodes, wakes sleeping actors, routes requests, and
stores actor data. Workers run our RivetKit code and connect out to the Engine.
This page covers the Engine, its worker pools, and how the PocketCoder
controller uses them. PC-224 covers workspace recovery and purge.

## Tested pins

| Part | Pin | License |
| --- | --- | --- |
| Engine image | `rivetdev/engine:3.1.2@sha256:e5f7f49edd099f2d1846801cda356ee9c97cad65d68e5e347a314a042fbb632d` (multi-arch, slim) | Apache-2.0 |
| Engine source | [`v3.1.2` at `a3970853`](https://github.com/rivet-dev/rivet/tree/a3970853120b1f7ef6df5fe03b64b3ec5b9032cb) | [Apache-2.0](https://github.com/rivet-dev/rivet/blob/a3970853120b1f7ef6df5fe03b64b3ec5b9032cb/LICENSE) |
| Worker runtime | `rivetkit@3.1.2` on `node:24.23.0-trixie-slim@sha256:83079001d4ca6bf276035aa1c7b819b9542fc87a858a4fdc52ccc014bbf92143` | Apache-2.0, MIT |
| Guest sandbox | `@rivet-dev/agentos-core@0.4.9` | Apache-2.0 |
| Package builder (tests and template owners, not in the worker) | `@rivet-dev/agentos-toolchain@0.4.9` | Apache-2.0 |

The worker image is built from [`deploy/rivet/worker`](../deploy/rivet/worker).
Its `bun.lock` pins every package. The image also holds the operator job and the
checks below. PC-223 replaces the reference actors with the PocketCoder Pi worker.

## Storage

The Engine needs no database. It keeps actor data in two places
([storage reference](https://rivet.dev/docs/deploy/self-host/control-plane/storage/)):

- **Log disk** (`storage.log_directory`): recent writes and the instance's storage
  identity. It must be block storage, one disk per instance, never shared. NFS is
  not supported. The Engine keeps 10% and at least 4 GiB free and refuses to start
  below that. A write is acknowledged after it reaches a majority of log disks.
- **Bucket** (`object_storage.primary`): the durable copy of every volume, written
  in the background about a minute after each write. S3, S3-compatible stores, GCS
  and Azure Blob are supported. A local `file_system` path is only for one
  instance on one machine.

There is no PostgreSQL backend. Run the Engine on block volumes that survive the
loss of a worker, on nodes that run no workspaces.

## Profiles

Both profiles live in [`deploy/rivet`](../deploy/rivet) and share
[`base`](../deploy/rivet/base).

| | `smoke` | `multi-worker` |
| --- | --- | --- |
| Use | local or single-node testing | capacity and worker failover |
| Engine | 1 instance, 250m / 1 GiB request, 2 GiB limit | 1 instance, 1 CPU / 4 GiB request and limit, Engine pool only |
| Engine storage | 20 GiB volume with log and `file_system` objects | 100 GiB log volume plus an S3-compatible bucket |
| Workers | 1 | 2, one per node, worker pool only |
| Worker size | 250m / 512 MiB request, 2 GiB limit | 1 CPU / 2 GiB request, 3 GiB limit |

Label nodes `pocketcoder.dev/rivet-pool=engine` or `=worker` for the
multi-worker profile. Taint them with the same key and `NoSchedule` to keep
other pods off. The Engine config sets every storage memory budget explicitly.
Without that, the defaults add up to more than 4 GiB: 1 GiB unflushed writes,
1.5 GiB loaded volumes, 1 GiB filesystem cache and 512 MiB rollbacks. That is how
an earlier unbounded Engine ran out of memory at 2,048 workspaces.

Upstream recommends three Engine instances for production, so that losing one
disk loses no acknowledged write. These profiles run one instance. A lost Engine
log disk loses about the last minute of writes, and an Engine restart pauses
all actors for about ten seconds. See [Open items](#open-items).

## Credentials

| Credential | Lifetime | Who can read it |
| --- | --- | --- |
| Engine admin token (`rivet-engine-admin`) | until rotated | Engine pods and the `rivet-operator` job, both on the Engine pool |
| Bucket keys (`rivet-engine-bucket`) | until rotated | Engine pods. Prefer workload identity and omit them. |
| Worker token (`rivet-worker-token`) | 24 hours | worker processes. It can register nodes and manage actors in one Rivet namespace. |
| Client token (`rivet-client-token`) | 24 hours | the PocketCoder controller and check pods. It can manage and reach actors in one namespace. |

The `rivet-operator` CronJob runs every 12 hours. It writes the full pool
config, issues new scoped tokens ([scoped tokens](https://rivet.dev/docs/jwt)),
and restarts the workers so they connect with the new token. Workers read the
token once at startup, so the restart is required. Rotation moves actors between
pods. For about 30 seconds some calls fail with `guard.actor_stopped_while_waiting`
(HTTP 503). Clients must retry it.

Guests run inside agentOS in the worker process. They see their own virtual
filesystem and environment, never the worker's. Worker pods mount no service
account token. Their egress policy allows DNS, the Engine and public addresses
only. The cloud metadata server and the Kubernetes API are blocked. Pi calls the
model from the worker process, so add the model gateway address and the
controller's agent listener explicitly when they are private.

Inside the worker, each guest's network follows its template's `network`:
unrestricted means public addresses, restricted means only the listed domains
and ports. agentOS blocks private, loopback and link-local addresses for every
guest, whatever the template says.

Engine peer traffic on port 6421 is unauthenticated. The network policy limits it
to Engine pods.

## Install

The [combined Helm chart](deployment.md#install-the-controller-rivet-and-e2b-together)
installs the Engine, workers and operator in the release namespace. Use that
namespace in the check and upgrade commands below.

Build and push the reference image for the operator and Engine checks:

```sh
docker build -t <registry>/pocketcoder-rivet-worker:<tag> deploy/rivet/worker
```

In the profile's `kustomization.yaml`, set the `images` entry's `newName` to the
pushed repository and replace `newTag` with `digest: sha256:<digest>`.

For `multi-worker`, set the bucket, prefix, region and HTTPS endpoint in
`engine.json`. Give each deployment its own bucket or prefix. Then, from a
trusted host:

```sh
kubectl apply -k deploy/rivet/multi-worker
# The token is generated on this host and never printed.
openssl rand -hex 32 | tr -d '\n' | kubectl -n rivet create secret generic rivet-engine-admin --from-file=token=/dev/stdin
# Only for key-based bucket access. Write the keys into a mode 0600 file first.
kubectl -n rivet create secret generic rivet-engine-bucket --from-env-file=/secure/rivet-bucket.env
kubectl -n rivet rollout status statefulset/rivet-engine
kubectl -n rivet create job --from=cronjob/rivet-operator rivet-operator-init
kubectl -n rivet wait --for=condition=complete job/rivet-operator-init
kubectl -n rivet rollout status deployment/rivet-worker
```

The env file holds `access-key-id=` and `secret-access-key=` lines.

### Check

```sh
sed 's|image: pocketcoder-rivet-worker|image: <worker image>|' deploy/rivet/check.yaml | kubectl -n rivet apply -f -
kubectl -n rivet exec rivet-check -- node check.ts write demo 100 10 16   # 100 actors, 10 writes each
kubectl -n rivet exec rivet-check -- node check.ts read demo 100 0 16     # rows, missing ids, sha256, nodes
kubectl -n rivet exec rivet-check -- node check.ts probe demo             # guest credential probe
kubectl -n rivet delete pod rivet-check
```

`write` records every acknowledged id. `read` reports ids that were acknowledged
but are missing, a digest of all rows, and the worker that served each actor.

## Restart and upgrade

Restart the Engine with `kubectl -n rivet delete pod rivet-engine-0`. Actors are
unavailable until the new pod is ready. Workers reconnect on their own.

To upgrade, read the [upstream upgrade notes](https://rivet.dev/docs/deploy/self-host/control-plane/upgrades/),
change the Engine image digest and apply. Take a backup first. Upgrade the
worker's `rivetkit` in the same change when the release notes require it. A
worker rollout drains actors at the pool's eviction pace (5 s delay, 60 s period).
The worker grace period of 120 s covers that plus the 30 s actor stop limit.

## Backup and restore

A backup needs the **log disk and the bucket together**, taken while the Engine is
stopped. A bucket alone is not enough: an Engine restored from only the bucket
started, reported healthy on `/health`, but never served storage. It logged
`tablet maintainer left storage discovery and no live member can take the grant`
for 15 hours. The log disk holds the storage identity that the bucket refers to.

1. Stop the Engine: `kubectl -n rivet scale statefulset/rivet-engine --replicas=0`.
   Wait until `rivet-engine-0` is gone.
2. Copy the bucket prefix to a backup bucket, for example
   `aws s3 sync s3://<bucket>/<prefix>/ s3://<backup-bucket>/<prefix>/`.
   With the `smoke` profile, the objects are on the log volume and step 3 covers them.
3. Archive the log volume with [`storage-pod.yaml`](../deploy/rivet/storage-pod.yaml):

   ```sh
   kubectl -n rivet apply -f deploy/rivet/storage-pod.yaml
   kubectl -n rivet exec rivet-storage -- tar -C /data --exclude=log/cold-cache -czf - log objects > /secure/backups/rivet.tgz
   kubectl -n rivet delete pod rivet-storage
   ```

   Use `log` alone for `multi-worker`. The read cache in `log/cold-cache` is disposable.
4. Start the Engine: `kubectl -n rivet scale statefulset/rivet-engine --replicas=1`.

The Engine was down for 41 to 45 seconds per backup in the tests. Store
archives off the cluster with mode 0600.

To restore, use a new namespace and a new bucket or prefix. Never point two
Engines at one bucket.

1. Create the namespace with the `pod-security.kubernetes.io/enforce=restricted` label.
2. For `multi-worker`, copy the backup prefix into the new bucket and set it in `engine.json`.
3. Create a 20 GiB (`smoke`) or 100 GiB (`multi-worker`) PVC named `data-rivet-engine-0`,
   apply the storage pod, and unpack the archive with
   `tar -C /data --no-same-owner --no-overwrite-dir -xzf -`. Delete the storage pod.
4. Apply the profile with the new namespace. Create a new admin token, run the
   operator job, and check with `check.ts read`.

Do not use bucket versioning on RustFS 1.0.1. The Engine rewrites its heartbeat
objects every few seconds. After 15 hours of versions, RustFS failed to list the
heartbeat prefix (`metacache element exceeds the 16777216 byte limit`), and the
Engine fenced itself and restarted five times. On S3 or GCS, versioning needs a
lifecycle rule that removes noncurrent versions within a day.

## Connect PocketCoder

Each workspace is one `workspace` actor, keyed by workspace ID and template
digest. The actor dials the controller's agent listener with the workspace's
one-use registration secret, like a VM supervisor. It runs Pi in one agentOS
sandbox and keeps the session journal and Pi's conversations in actor storage.
Model access stays an expiring lease that the actor writes into the sandbox.

Use the `rivet-worker` digest from the same tested candidate as the controller.
Find both digests in `published.json` from the
[candidate image workflow](candidate-images.md). For a test deployment using a
local build, push the image and use the repository and digest from the registry:

```sh
git archive HEAD | docker build -f deploy/rivet/workspace-worker.Dockerfile \
  -t <registry>/pocketcoder-workspace-worker:<tag> -
docker push <registry>/pocketcoder-workspace-worker:<tag>
docker buildx imagetools inspect <registry>/pocketcoder-workspace-worker:<tag>
```

First update the operator's reference image and rerun its Job. The refreshed
worker token needs pool read and update access before the worker can register.
Add this entry to `patches` in the deployment profile's `kustomization.yaml`
and replace the example reference in both fields with the selected digest:

```yaml
- target: { kind: Deployment, name: rivet-worker }
  patch: |
    apiVersion: apps/v1
    kind: Deployment
    metadata:
      name: rivet-worker
    spec:
      template:
        spec:
          containers:
            - name: worker
              image: registry.example/pocketcoder-workspace-worker@sha256:<digest>
              env:
                - name: POCKETCODER_WORKER_IMAGE
                  value: registry.example/pocketcoder-workspace-worker@sha256:<digest>
```

Apply the profile with `kubectl apply -k`. The existing image mapping supplies
the reference image for the operator. Run the ledger and guest checks before
switching the worker or in a separate reference pool.
Check the workspace pool with a managed PocketCoder session.

Set the v1 template kind to `agent`. Read `/opt/pocketcoder/workload.json` from the worker image to pin the runtime
and adapter digest in your single-service template. Use the same image digest
in the template. The Pi service command, adapter interface and credential
environment are in the descriptor. Verify the worker registers with the Engine
and completes a managed session before routing users to it.

Set these on the controller:

| Setting | Value |
| --- | --- |
| `POCKETCODER_RIVET_ENDPOINT` | The Engine's HTTP origin, for example `http://rivet-engine.rivet:6420` |
| `POCKETCODER_RIVET_NAMESPACE` | The Rivet namespace of the worker pool |
| `POCKETCODER_RIVET_POOL` | The worker pool name |
| `POCKETCODER_RIVET_TOKEN_FILE` | A file with the one-day client token (`rivet-client-token`) |
| `POCKETCODER_WORKSPACE_SERVER_URL` | The agent listener origin the workers can reach |

The controller reads the token file on every Engine call, so the operator's
daily replacement needs no restart. Workers and workspaces never see it.

Templates for this provider are `service` templates whose image and pins match
the deployed worker. See [choose a runtime](templates.md#choose-a-runtime-rivet-or-e2b)
for what Rivet workspaces support. Previews, terminals and displays
return `409 operation.unsupported`. Pi calls the model from the worker. The
template's network rules apply to the agent's tools in the sandbox, which never
reach private, loopback or link-local addresses, so `allowPrivate` rules are
refused at launch. A template can add pinned CLI packages to the agent's shell;
see [add a CLI to a Rivet workspace](templates.md#add-a-cli-to-a-rivet-workspace).
Use [template instructions and skills](templates.md#add-instructions-and-skills-to-a-rivet-template)
to give Pi pinned session content. A Pi service can also set `PI_AGENT_INSTRUCTIONS`.

Set `POCKETCODER_INPUT_STORAGE` on the controller to accept managed uploads.
The worker uses a short-lived grant scoped to the current execution's input
manifest. It verifies the file size and digest and mounts the staged bytes
read-only for the turn. The controller supplies the same accepted input
references after recovery, even when older chat records have expired. The
worker deletes its staged copies when the turn ends. The recovery archive
holds the session's own files. Submit new Rivet attachments in a turn that
runs in the Pi sandbox. Turns attached to E2B use the target's filesystem.

Pi can use `publish_file` to return a downloadable result from a declared
output root. The controller retains the result for the template's export
retention period. See [Publish a generated file](managed-session-work.md#publish-a-generated-file).

Sibling sessions of one owner share one actor when the worker reports
`parallel-conversations`. Each conversation keeps its own Pi state.

When a worker crashes, the Engine keeps its actors marked connectable for
minutes, so the actor record shows no loss. The first sign is the actor's
dropped connection to the controller. Set a short
`lifecycle.timeouts.disconnectGrace` (the tests use `15s`) so the controller
replaces the workspace soon after. Sessions then continue on a new actor with
their history and saved files (see below).

## Recovery, sleep and purge

The controller keeps everything a Rivet session needs to continue. The actor's
storage on the Engine is only a working copy.

- **Saved files.** The worker's Pi adapter reports `recovery-points`. After each
  completed turn the actor saves the conversation's folder
  `/workspace/<session ID>` as a [recovery point](managed-runtime.md#session-files)
  on the controller. Only files and folders are saved: agentOS cannot read
  symlinks or file modes, so symlinks are skipped and modes are not kept.
- **Worker loss.** The controller notices a lost worker in two ways: the
  control connection drops, or it sends nothing for three heartbeat intervals
  (45 seconds), which covers a frozen or cut-off worker. After
  `disconnectGrace` the workspace fails. Session recovery revokes the old
  leases and places one new workspace for the sessions that shared it. The new
  actor installs each session's last saved folder before its next turn, and Pi
  starts from the controller's history up to that turn. A turn that was running
  ends `lost` and is never run again. In the live check the running turn ended
  62 seconds after the worker froze and the next turn read the saved file
  8 seconds later.
- **Restarted actors.** An actor that the Engine starts again without its launch
  input (for example on a new worker after a crash) destroys itself. Its
  one-use registration secret is spent, so it could never serve its workspace
  again. Destroying it deletes the old conversations in its storage. The Engine
  restarted such an actor about 45 seconds after its worker died.
- **A worker that comes back.** A frozen worker that resumes still holds the old
  actor. The controller refuses its reconnect, so the actor destroys itself, and
  nothing it sends reaches the session.
- **Sleep and wake.** A ready actor stays awake while its workspace is ready. Set
  the profile's `idleSeconds` to release idle actors. The next turn wakes the
  session on a new actor from its saved files. Sessions that shared the released
  actor share one new actor, even when their turns arrive together.
- **Purge.** A session purge destroys every actor the session used. The Engine
  deletes an actor's storage with it. A sibling session on a purged actor moves
  to a new actor with its own saved files. Closing one chat removes only its
  saved files; its siblings keep their actor.
- **Engine backups.** An Engine backup can still hold the storage of actors that
  were destroyed after it. If such a backup is restored, those actors wake
  without their launch input and destroy themselves. Keep Engine backups only as
  long as your deletion policy allows.
- **Controller database restores.** A controller restored from an older
  PostgreSQL backup refuses the reconnect of actors created after the backup, and
  they destroy themselves. Its sweep deletes saved files written after the backup
  within a minute. Purges accepted after the backup run again from the deletion
  journal.

Diagnostics:

- `ws <workspace>: closed after missed heartbeats` in the controller log means a
  worker stopped sending frames.
- A session whose files could not be restored shows a request ending `failed`
  with `restore_failed`; the next request tries again.
- List live actors with the client token: `GET /actors?namespace=<ns>&name=workspace`.
  Every actor's key starts with a workspace ID. An actor whose workspace is
  terminal is an orphan; destroy it with `DELETE /actors/<actor id>?namespace=<ns>`.

`bun run example:e2e:rivet-recovery` checks all of this on one host with Docker:
a real Engine, two workers, PostgreSQL, the lease issuer and gateway and a
deterministic model. It freezes a worker during a turn, restores on the second
worker, resumes the frozen worker as a stale writer, releases and wakes idle
chats, purges a chat through a controller restart, and restores the database
from a backup taken before the purge. At the end no actor and no saved file is
left.

`bun run example:e2e:rivet-managed-sessions --image <E2B Rivet image@sha256:...>`
checks managed sessions on this provider and on [self-hosted E2B](e2b-rivet.md)
with one client installed from the packed SDK and CLI. It needs Docker for a
local Engine and the E2B settings of `example:e2e:e2b-rivet`.

## Admission and overload

The Engine bounds its queues and refuses extra work with typed errors and retry
hints. It does not wait without limit and does not drop accepted writes. It has
no per-tenant quota or fair share. PocketCoder's queue and owner limits must
provide tenant fairness (PC-223). The 3.1.2 config reference lists the bounds.
Examples are `maintainer_inbox_capacity` (4,096), `maintainer_max_requests`
(1,024) and `log_shard.max_admission_wait_ms` (1 s).

Errors clients must retry with backoff and the same request id:
`depot.overloaded`, `depot.unavailable`, `sqlite.storage_overloaded`,
`guard.service_unavailable` (with `retry_after_ms`),
`guard.actor_stopped_while_waiting` and `guard.request_timeout`.
`guard.request_outcome_unknown` (HTTP 409) and `core.internal_error` may already
have taken effect, so only an idempotent request may be retried.

## Known throughput limits

Measured on 4 December 2026 on the multi-worker profile. The Engine ran on a
4-vCPU node with its 4 GiB limit. Two workers ran on 8-vCPU nodes. One client
pod wrote SQLite rows through the gateway. The bucket was RustFS 1.0.1 in the same
cluster, without versioning.

| Load | Accepted | Refused | p50 / p99 / max | Engine memory |
| --- | --- | --- | --- | --- |
| 2,048 actors × 5 writes, 256 in flight | 10,238 of 10,240 | 2 `core.internal_error` | 0.43 s / 2.6 s / 15.6 s | peak 1.3 GiB RSS |
| 8,192 actors × 3 writes, 512 in flight | 21,092 of 24,576 | 3,484 typed overload or timeout errors | 2.0 s / 22.1 s / 61.0 s | peak 2.1 GiB RSS |
| 20 actors × 5 writes after the burst | 100 of 100 | none | 0.05 s / 1.0 s | 1.5 GiB |

No Engine or worker restarted during the runs. Worker memory peaked at 708 MiB.
The 2,048-actor run kept every acknowledged id (`missing: 0`). The 8,192-actor run
read back exactly the 21,092 acknowledged rows. Its id list was lost with a
replaced check pod, so that run is a count check only.

Ten minutes after the burst, the validation bucket (RustFS with a 1 GiB limit)
ran out of memory while the Engine moved the new data into it. The Engine lost
its storage lease and restarted in a loop until the bucket came back. With the
bucket at a 4 GiB limit, the Engine recovered by itself and every digest matched.
Size the bucket service for bursts, and treat bucket errors as an Engine outage.
The 2,048-actor load is the actor count of that earlier failure, not its workload. That
deployment ran Pi sessions with alarms, sleep and model calls. Keep at most about 256 requests
in flight per Engine instance at this size. Above that, the p99 passes 20 seconds.
Waking thousands of sleeping actors at once gets refused until the wake-ups settle.

## Alarms

The Engine serves Prometheus metrics on port 6430. Workers serve them on
port 8080 at `/metrics`. The network policies admit scrapes only from the
`monitoring` namespace. `/health` reports `ok` even when storage is unusable, so
alert on the storage metrics below.

| Alarm | Condition | Action |
| --- | --- | --- |
| Engine down | `up{job="rivet-engine"} == 0` for 2 min, or any Engine container restart | Check pod events and the last log lines. A `topology fenced this worker's lease` line means bucket errors. |
| Memory pressure | `rivet_process_resident_memory_bytes` above 80% of the container limit for 5 min | Shed new workspaces in PocketCoder. Lower budgets or raise the limit. |
| Storage refusals | `rate(rivet_depot_client_command_rejections_total[5m]) > 0` for 10 min | Reduce admitted work. Check queue depth and disk latency. |
| Queue pressure | `rivet_ups_request_queues_near_full > 0` or `rivet_depot_alarm_operations / rivet_depot_alarm_operation_capacity > 0.8` for 5 min | The second is the warning the earlier Engine logged before it failed. Pause new workspaces. |
| Loaded volumes | `rivet_depot_tablet_loaded_volumes / rivet_depot_tablet_loaded_volume_capacity > 0.8` | Add capacity or let idle actors sleep. |
| Bucket errors | `rate(rivet_depot_object_store_request_duration_seconds_count{result!~"ok\|not_found"}[5m]) > 0` | Check the bucket service and credentials. Data waits on the log disk. |
| Log disk | `rivet_host_disk_free_bytes / rivet_host_disk_total_bytes < 0.15` | Grow the volume. The Engine stops below 10% free or 4 GiB. |
| Worker placement | available `rivet-worker` replicas below desired for 5 min, or all on one node | Check node labels, taints and spread. |

## Open items

- **Three Engine instances.** The test cluster has one node outside the workspace
  workers, so only one Engine instance was run. Next: run three instances with
  `api_peer.advertise_address` and per-instance zones on three Engine hosts.
- **Pi workload.** The saturation test used SQLite writes, not Pi sessions
  with alarms. PC-221 repeats the 2,048-workspace case through the PocketCoder API.
- **Token reload.** Workers need a restart to use a new token. Upstream has no
  token file reload yet. Until then, rotation causes the ~30 second retry window above.
