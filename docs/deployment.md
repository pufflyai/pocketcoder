# Deployment

## Container images

The [candidate image workflow](../.github/workflows/images.yml) builds eight roles
from one source commit for Linux amd64 and arm64.

| Role | Contents | Recipe |
| --- | --- | --- |
| `server` | Controller, public `pocketcoder` command, Docker CLI and kubectl | [server.Dockerfile](../deploy/image/server.Dockerfile) |
| `workspace` | Supervisor and native session producers | [Dockerfile](../deploy/image/Dockerfile) |
| `desktop` | Workspace runtime with an X11 desktop and VNC | [desktop.Dockerfile](../deploy/image/desktop.Dockerfile) |
| `browser` | Workspace runtime with Chromium | [browser.Dockerfile](../deploy/image/browser.Dockerfile) |
| `egress` | Restricted-network sidecar proxy | [Egress Dockerfile](../packages/egress/Dockerfile) |
| `manager` | Managed-account operator service and kubectl | [manager.Dockerfile](../deploy/image/manager.Dockerfile) |
| `gateway` | Developer sign-in and scoped machine credentials | [gateway.Dockerfile](../deploy/image/gateway.Dockerfile) |
| `rivet-worker` | Rivet worker with the agentOS workspace runtime | [workspace-worker.Dockerfile](../deploy/rivet/workspace-worker.Dockerfile) |

Every image must pass Trivy 0.74.0 with zero HIGH or CRITICAL findings, including
findings without an upstream fix. CI keeps the scanner/database versions, scan
reports, SBOMs and exact image archives. Native Ubuntu runners exercise those
archives through Docker and Kubernetes before any registry writes. Desktop
images must stay below 1.5 GB. See [candidate images](candidate-images.md) for
the build, scan and role checks.

Publication uses only `ghcr.io/<owner>/<repo>/<role>:candidate-<full-commit>`
and architecture tags ending in `-amd64` or `-arm64`. The `published.json`
artifact records immutable architecture and multi-architecture digests. Use
those recorded digests in deployments; candidate publication does not update
`stable` or `latest`. Released versions also carry `<role>:<version>` and
`<role>:latest` tags (see the [release checklist](release.md#after-tagging)), but
deployments should still pin digests.

Set `POCKETCODER_EGRESS_IMAGE` to the recorded egress digest. Without it,
restricted templates cannot start. The bundled kubectl 1.35.9 permits Kubernetes
API server versions 1.34–1.36 under the [version skew policy](https://kubernetes.io/releases/version-skew-policy/#kubectl).
The candidate flow uses a pinned Kind 0.33.0 fixture with Kubernetes 1.35 nodes;
existing checks with Kubernetes 1.37 nodes do not prove supported kubectl version compatibility.

Real coding-agent images extend the workspace base and install only their agent
CLI and application environment. If they use another base, they must provide
a measured native session producer and its workload descriptor

Promote a source template after building its workspace image with `pocketcoder
templates render`. The renderer accepts the immutable image reference and
typed deployment overrides, validates the final manifest, and derives its
version from the normalized content:

```sh
pocketcoder templates render templates/codex.yaml \
  --image "registry.example/codex@sha256:<64-hex-digest>" \
  --out deploy/templates
```

Mount only the rendered output directory at `POCKETCODER_TEMPLATE_DIR`. Keep
the source manifest unchanged so the same build inputs reproduce the same
deployment file and version.

Pin a deployment to the candidate digest recorded in `published.json`:

```yaml
services:
  server:
    image: ghcr.io/pufflyai/pocketcoder/server@sha256:<candidate-digest>
```

Private pulls require expiring, read-only registry authority held outside all
workspaces. GitHub Actions can use its job-scoped `GITHUB_TOKEN` after the
repository has package read access; give the job `packages: read` and log in
with `github.actor` and `secrets.GITHUB_TOKEN`. Keep registry credentials out
of templates, launch input and workspace images.

Build locally:

```sh
docker build -f deploy/image/server.Dockerfile -t pocketcoder-server:dev .
bun build packages/supervisor/src/index.ts --target bun --outdir deploy/image/dist
docker build -t pocketcoder-workspace:dev deploy/image
```

## Docker compose

Immutable inputs require the optional daemon-host publisher in
[input storage](input-storage.md#docker-projection). Set its private root and
explicit copy limits in `POCKETCODER_INPUT_STORAGE.projection`. Mount the root
into the controller at its identical host path. Workspaces receive only their
fresh directory at `/run/pocketcoder/inputs`, read-only from creation. Keep writable
work/output roots separate. The driver rejects aliases, parent/nested mounts and
unavailable daemon-host access. A schema declaration alone does not enable the
capability. The pinned trusted helper and Docker PID namespace support are required;
this setting does not enable Kubernetes projections or warm-pool projections.

[`deploy/compose/docker-compose.yaml`](../deploy/compose/docker-compose.yaml)
runs RustFS for local S3-compatible object storage. The `full` profile also runs
the server with an embedded PGlite database. For a full containerized control
plane, run the server image with:

- the docker socket mounted (`/var/run/docker.sock`) and the socket's gid in
  `group_add`, so the Docker driver can create workspace containers;
- a template directory mounted read-only at `POCKETCODER_TEMPLATE_DIR`;
- **an input directory mounted at the same absolute path on host and
  container**, with `POCKETCODER_INPUT_DIR` pointing at it. The driver writes
  one-time provider input files there and bind-mounts them into workspaces;
  since the host daemon resolves mount paths, the paths must match.
- `POCKETCODER_WORKSPACE_SERVER_URL=http://host.docker.internal:7081` so
  workspace containers can reach the server.

A complete, disposable worked example (server + PGlite + a locally
content-addressed workspace image) lives in
[`examples/`](../examples/README.md). Run
`bun run example:e2e:local` for the credential-free echo harness, or use the
same runner with the Pi example and an OpenAI-compatible model gateway.

Set RustFS credentials in your operator shell before starting Compose:

```sh
export RUSTFS_ACCESS_KEY="$(openssl rand -hex 16)"
export RUSTFS_SECRET_KEY="$(openssl rand -base64 32)"
docker compose -f deploy/compose/docker-compose.yaml up -d --wait
```

The RustFS S3 API is at `http://127.0.0.1:9000`. Open the console at
`http://127.0.0.1:9001` and sign in with those credentials to create buckets.
Clients inside the Compose network use `http://rustfs:9000`. Both host ports
bind only to loopback. Set `RUSTFS_IMAGE` to override the pinned image.

Keep the credentials in the operator environment, outside workspace input,
templates, and mounts. Reuse them when restarting Compose. The `rustfs-data`
volume keeps objects across container replacement and `docker compose down`;
adding `--volumes` deletes that data.

PocketCoder checkpoints still use controller-owned filesystem archives. The
server has no S3 checkpoint backend yet.

To also start the containerized server with persistent workspaces, use the
`full` profile in the same shell:

```sh
export POCKETCODER_AUTH_PEPPER="$(openssl rand -base64 32)"
export POCKETCODER_HOST_DATA_ROOT=/absolute/host/path/pocketcoder-data
mkdir -p "$POCKETCODER_HOST_DATA_ROOT"/{input,workspaces,checkpoints}
docker compose -f deploy/compose/docker-compose.yaml --profile full up -d --wait
```

Set `POCKETCODER_SERVER_IMAGE` to an exact candidate digest and use `--no-build`
to consume the published control plane without a local checkout build:

```sh
export POCKETCODER_SERVER_IMAGE='ghcr.io/pufflyai/pocketcoder/server@sha256:<candidate-digest>'
docker compose -f deploy/compose/docker-compose.yaml --profile full pull server
docker compose -f deploy/compose/docker-compose.yaml --profile full up -d --no-build server
```

`POCKETCODER_HOST_DATA_ROOT` must be absolute and mounted at the identical
path inside the server. The host Docker daemon, not the server container,
resolves bind sources for child workspace containers. Running the server
directly on the host needs no path mirroring:

```sh
export POCKETCODER_STORAGE_BACKEND=filesystem
export POCKETCODER_WORKSPACE_DATA_DIR=/var/lib/pocketcoder/workspaces
export POCKETCODER_CHECKPOINT_DIR=/var/lib/pocketcoder/checkpoints
```

The Docker filesystem path uses size-bounded disposable tmpfs mounts for live
workspace files. Preserved bytes travel over authenticated agent HTTP into
controller-owned archives. Checkpoint directories are never mounted into a
workspace. Restore installs verified bytes before setup and harness readiness.
See the [local checkpoint runbook](docker-checkpoint-round-trip.md) for the tested
development slice and its support boundary.

Use `POCKETCODER_SECRET_PROVIDER=file` plus an absolute
`POCKETCODER_SECRET_ROOT` for local `secretRef:` values. Only bounded regular
files beneath that root are accepted and they must be outside the
workspace/checkpoint roots. Runtime environment secrets are projected
read-only; repository credentials are read by the server and delivered only to
create-time setup over the authenticated supervisor connection.

## Kubernetes

The Kubernetes runtime driver creates one namespaced Job and short-lived input
Secret per workspace. Each declared persistence mount uses a bounded `emptyDir`.
Checkpoint bytes stream through the separate authenticated agent listener into a
private controller archive. A restore uses a new pod and fresh mounts on any
allowed node. The supervisor verifies and installs exact files before setup and
agent readiness. Workspace pods never mount controller storage.

Set `POCKETCODER_STORAGE_BACKEND=controller-archive` and
`POCKETCODER_CHECKPOINT_DIR` inside the controller's private block volume. No
shared live or checkpoint PVC is required. Set each template's
`resources.ephemeralStorage` to at least the sum of its mount limits plus 64 MiB
for logs and its writable layer. Requests and limits use the same value. The
trusted egress sidecar has its own resource budget. Writable memory paths,
including transfer staging in `/tmp`, remain bounded by their 256 MiB volume
limit and the workspace memory limit.

Set `POCKETCODER_KUBERNETES_RUNTIME_CLASS` to the installed RuntimeClass name,
for example `gvisor`. Every workspace and warm pod requests that exact class.
Missing or unusable handlers fail admission; there is no runtime fallback.
Install the handler on each selected node and review its scheduling and overhead
settings. See [RuntimeClass](https://kubernetes.io/docs/concepts/containers/runtime-class/)
and [local ephemeral storage](https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/#local-ephemeral-storage).

Run `bun run example:e2e:kubernetes-checkpoint` with Docker, kind and kubectl.
The isolated two-node fixture verifies exact binary files before restore setup,
a working echo agent, RuntimeClass selection and owned pod cleanup. It deletes
its own cluster and private controller data. Hosted gVisor proof is tracked in PC-84.

Restricted templates require Kubernetes 1.29 or newer with the `SidecarContainers` feature
enabled; 1.33 or newer is recommended because native sidecars are stable there. PocketCoder adds a
restartable init sidecar and startup probe. Only that trusted sidecar receives `NET_ADMIN` plus the
transient `SETUID`/`SETGID` capabilities needed to drop to UID 999 after installing the rules; the
UID transition clears all three before the proxy begins serving. The sidecar alone mounts the
per-workspace egress Secret holding the compiled allow rules and the audit callback credential; the
workspace container remains non-root, capability-free, read-only, and unable to mount it.

[`deploy/kubernetes/pocketcoder.yaml`](../deploy/kubernetes/pocketcoder.yaml)
contains separate controller/workspace service accounts, least-privilege
Role/RoleBinding, a single-replica server Deployment, Service, and PVC:

For a DOKS recipe with a private controller block volume, strict image preflight
and optional public HTTPS, see the
[DigitalOcean Kubernetes example](../deploy/digitalocean/README.md).

```sh
kubectl create namespace pocketcoder
kubectl -n pocketcoder create configmap pocketcoder-templates \
  --from-file=/path/to/reviewed/templates
kubectl -n pocketcoder apply -f deploy/kubernetes/pocketcoder.yaml
```

Supply deployment-reviewed template manifests, then replace the image and PVC
storage class/size first. The manifests under `examples/templates` contain
placeholder image references and are not production defaults. Run one
server replica—the connection hub and scheduler are intentionally
single-active. Workspace Jobs use the unprivileged `pocketcoder-workspace`
service account, not the controller account.

Use driver-level scheduling settings to keep all workspace and warm-pool Jobs
on a labeled, tainted node pool:

```sh
export POCKETCODER_KUBERNETES_NODE_SELECTOR='{"example.com/workload":"agent-workspace"}'
export POCKETCODER_KUBERNETES_TOLERATIONS='[{"key":"example.com/workload","operator":"Equal","value":"agent-workspace","effect":"NoSchedule"}]'
```

The selector must be a JSON object with string values. Tolerations must be a
JSON array. This release supports only the `NoSchedule` effect.

Memory-backed writable paths are mounted with the template uid/gid. Kubernetes
Jobs set pod `fsGroup` to the template gid with
`fsGroupChangePolicy: OnRootMismatch`; Docker tmpfs mounts set `uid`, `gid`,
and `mode=0700`. Do not rely on image-directory ownership beneath an
`emptyDir` or tmpfs mount.

Run the real-cluster ownership probe against the production storage/runtime
context before rollout:

```sh
POCKETCODER_KUBERNETES_CONFORMANCE=1 \
POCKETCODER_KUBERNETES_NAMESPACE=pocketcoder \
bun test packages/drivers/src/kubernetes/kubernetes-conformance.test.ts
```

To test a labeled, tainted workspace node pool, also set
`POCKETCODER_KUBERNETES_CONFORMANCE_IMAGE` to a digest-pinned image and set the
two scheduling variables above. Then run:

```sh
POCKETCODER_KUBERNETES_CONFORMANCE=1 \
bun test packages/drivers/src/kubernetes/kubernetes-scheduling-conformance.test.ts
```

With `POCKETCODER_SECRET_PROVIDER=kubernetes`, a template value
`secretRef:git-credentials/token` resolves key `token` from Secret
`git-credentials`. Repository credentials travel only in the authenticated
setup contract and are cleared before the harness starts; runtime environment
secrets remain read-only projected files. Secret names/values are not stored in
checkpoint manifests.

## Self-hosted E2B

The `e2b` driver runs service workspaces as Firecracker VMs on a private E2B
installation. See [self-hosted E2B with Rivet](e2b-rivet.md) for setup.

| Part | Location or pin |
| --- | --- |
| Driver | `packages/drivers/src/e2b/` |
| VM recipe | `packages/drivers/src/e2b/template-recipe.ts`: Ubuntu 24.04 by digest, Docker 29.10.1 static x86_64 by SHA-256 |
| Recipe build command | `bun run --cwd packages/drivers template:e2b <template.json>` |
| Controller settings | `packages/server/src/config/e2b-config.ts` |
| Rivet session producer | `packages/supervisor/src/sessions/rivet.ts` |
| E2B SDK | `e2b` 2.64.0 |
| E2B server | Upstream runtime `825e7fa31d93a64fc0b2456caa6c69d4c0ce1d47` (Embed) |
| Rivet Sandbox Agent | `sandbox-agent` 0.5.7 and image `rivetdev/sandbox-agent:0.5.7` by digest |
| Pi | `@earendil-works/pi-coding-agent` 0.83.0 |
| E2B settings PocketCoder needs | `disk_mb` and `max_length_hours` raised in the team tables, and `ALLOW_SANDBOX_INTERNAL_CIDRS` set to the agent listener's address on each orchestrator |

Sessions, requests, history and files live in the controller's store, not in a
VM. Keep the store (PostgreSQL, or the PGlite data folder in `POCKETCODER_DIR`)
and `POCKETCODER_SECRET_KEY` across restarts. Keep the agent listener at the
same address (`POCKETCODER_WORKSPACE_SERVER_URL`). A restarted controller then
finds its running VMs by their E2B metadata, and their supervisors reconnect.
VMs it has no record of are left alone.

## Rivet Engine

Lightweight workspaces run as actors on a standalone Rivet Engine and its worker
pools. [`deploy/rivet`](../deploy/rivet) has a one-worker `smoke` profile and a
`multi-worker` profile with separate Engine and worker pools. Both pin
`rivetdev/engine:3.1.2` and `rivetkit@3.1.2`. Install, credentials, backup and
restore, restart and upgrade, and measured limits are in
[Standalone Rivet Engine](rivet-engine.md).

- Back up the Engine's log disk and its bucket together, with the Engine stopped.
  A bucket alone does not restore.
- Only the Engine and its operator job read the Engine admin token. Workers and
  clients get one-day tokens scoped to one Rivet namespace.
- Keep at most about 256 requests in flight per 4 GiB Engine. Above that, the
  Engine refuses work with typed overload errors, and the p99 passes 20 seconds.
- The controller, not the Engine, holds what a Rivet session needs to continue:
  its turns in the database and its saved files in `recovery/` in the data
  folder. Back them up with the controller. Losing an Engine or its backup loses
  only running turns; sessions continue on new actors from their saved files.
- Set a short `disconnectGrace` on Rivet templates (the tests use `15s`). The
  controller also drops a control connection that sends nothing for 45 seconds,
  so a frozen worker's sessions move after about one minute.
- Workers copy a session's folder into a private temporary folder while they
  save or restore it, and delete it right after. Give workers local scratch
  space for the largest session folder (at most 512 MiB).

See [recovery, sleep and purge](rivet-engine.md#recovery-sleep-and-purge) for
lifetimes and diagnostics.

## Store

PocketCoder keeps its state in PostgreSQL or in embedded PGlite. Both use the
same schema, migrations and queries.

- **PostgreSQL** is the store for server deployments. Setting
  `POCKETCODER_DATABASE_URL` selects it. Use your provider's managed backups,
  point-in-time recovery and multi-AZ storage.
- **PGlite** is the store for local, desktop and single-binary use. It is the
  default when no database URL is set, or when `POCKETCODER_STORE=pglite`.

With PostgreSQL:

1. Run `pcd db migrate` once before controllers of a new release start. It
   applies pending migrations under a schema-scoped advisory lock. A controller
   refuses to start while migrations are pending, so startup never changes a
   shared schema. `pcd db status` lists applied and pending migrations.
2. Set `POCKETCODER_AUTH_PEPPER` from a secret. Machine key digests use it, so
   an upgraded database must keep the pepper it was written with.
3. Mount a small private volume at `POCKETCODER_JOURNAL_DIR` for the deletion
   journal (see [restore](#restore-a-postgresql-database)). It is required.
4. `POCKETCODER_DIR` still holds private controller files: the local admin
   socket and account state. It holds no database.

Only one controller runs per schema. It takes a PostgreSQL advisory lock at
startup, and a second controller fails with "a PocketCoder coordinator is
already active". The lock lives on one database session, so connect directly or
through a session-mode pooler, never PgBouncer in transaction mode. The
controller does not yet notice a lost session (for example after a database
failover); restart it after a failover. Local store commands such as
`pcd keys revoke --id` need `POCKETCODER_JOURNAL_DIR` and a stopped controller;
prefer the API while it runs.

Folder backups (`pcd backup`), off-node backups and folder recovery
(`pcd recovery`) copy the PGlite data folder. With PostgreSQL they refuse with
"Use your database's backups instead".

### Restore a PostgreSQL database

A database restore goes back in time. Without help it would bring back keys
that were revoked, secrets that were retired, templates that were retired and
conversations that were deleted after the backup.

The deletion journal prevents that. Every revocation, retirement and deletion
is written to the journal before the database commits it. The journal lives on
its own volume, so a database restore does not roll it back. At every start the
controller replays the whole journal. Each record names an exact key, secret,
template or conversation, so replaying it again changes nothing that is still
current.

To restore:

1. Stop the controller.
2. Restore the database with your provider's tools, for example a point-in-time
   restore into the same database URL.
3. Keep the same `POCKETCODER_JOURNAL_DIR` volume. Do not restore it from a
   backup. A database that was bound to a journal refuses to start with an
   empty or different journal.
4. Run `pcd db migrate` if the restored database is from an older release.
5. Start the controller. It replays the journal before serving requests.

The replay also clears the rows of workspaces that were purged and marks deleted
checkpoints deleted again. Their files were already removed by the purge.

Rotating the auth pepper also invalidates every machine key, but it does not
cover secrets, templates or conversations. Use the journal for those.

## GitOps bootstrap

A new environment can come up from Git alone. Nobody needs to run
`pcd superuser create`, exec into the controller pod or port-forward. Declare the
principals in a principal file, mount it into the controller, and point
`POCKETCODER_PRINCIPALS_FILE` at it. The controller reads the file once at
startup, before it serves requests. If the file is invalid or a target cannot be
written, the controller stops with an error naming the problem, and Kubernetes
restarts it. Later failures during renewal are logged and retried.

```json
{
  "principals": [
    {
      "name": "app-backend",
      "scopes": ["templates:read", "workspaces:create", "workspaces:read"],
      "templates": ["app-agent"],
      "admission_template": "app-standard",
      "key": {
        "lifetime_hours": 720,
        "renew_before_hours": 240,
        "overlap_minutes": 60,
        "target": {
          "kind": "kubernetes-secret",
          "namespace": "app",
          "name": "pocketcoder-backend-key",
          "key": "token"
        }
      }
    }
  ],
  "admission_map": { "kind": "file", "path": "/var/run/pocketcoder-admission/map.json" }
}
```

What the controller does with the file:

- **Principals.** Each entry is a managed principal. Its ID is a UUID derived from
  its name, so it is the same after every restart and in every environment. The
  controller creates missing principals and updates scopes and templates to match
  the file. A second start with the same file changes nothing.
- **Only managed principals are touched.** A principal is managed when its ID is
  the one derived from its name. Principals made with `pcd principals create`
  keep random IDs and are never changed. If the file names such a principal, the
  controller refuses to start and names it; rename or remove it first.
- **Removal disables.** When an entry leaves the file, the controller disables
  that principal and revokes its keys. It never deletes it. Put the entry back to
  re-enable it; the controller then issues a new key.
- **Keys.** For an entry with `key`, the controller issues a machine key and
  writes the token once to `target`. Nothing in Git holds a token, and tokens
  never appear in logs or process arguments. The controller never stores tokens;
  on each pass it reads the target back and checks the token. It issues a new key
  and rewrites the target when the token is missing, revoked, for other grants,
  or less than `renew_before_hours` from expiry. The previous key stays valid for
  `overlap_minutes`, then the controller revokes it. Passes run at startup and
  every five minutes. Defaults: 720 hours lifetime, 240 hours renewal window,
  60 minutes overlap. Managed principals cannot hold `admin`, and `owner` is
  reserved.
- **Pepper rotation.** After the pepper changes (for example on a restore with a
  new pepper), no stored token verifies. The same pass detects this and re-issues
  every managed key to its target.
- **Admission map.** `admission_map` names a target for a JSON document that maps
  each principal ID to its `admission_template`. An external admission hook reads
  it from there. Because IDs derive from names, the hook can also get the map
  without the controller: `pcd principals admission-map --file principals.json`
  prints it, so a GitOps pipeline can render it into the hook's own config.

Session profiles and issuers can also be declared per principal. See
[consumer setup](managed-consumers.md) for a complete `issuers` and `profiles`
example, limits, token-file rotation and template release pins. Removed profiles
stay disabled for new sessions while existing sessions keep their last settings.
Managed-only deployments need no vault encryption key. Queue limits default to
eight requests and 8 MiB per session; the history seed defaults to 1 MiB.

`pcd principals plan` includes profile and issuer changes. Apply the mounted file
immediately with `pcd principals reconcile`, or wait for the next five-minute
pass. Keep the controller running when its principals ConfigMap changes.

Secret targets:

| `kind` | Fields | Notes |
|--------|--------|-------|
| `file` | `path` (absolute) | Written atomically with mode 0600. Mount a volume the consumer can read. |
| `kubernetes-secret` | `namespace`, `name`, `key` | Applied with `kubectl apply` from stdin. The controller needs `get`, `create` and `patch` on that Secret. |

The consumer reads the token from its Secret or file and must pick up changes
within the overlap window. A Secret mounted as a volume updates in place; a
Secret read into an environment variable needs a restart, so give it a longer
`overlap_minutes`.

Preview changes before you roll them out:

- set `POCKETCODER_PRINCIPALS_DRY_RUN=true` to log the plan at startup and apply
  nothing (no principals, keys, targets or admission map are written); or
- on a running controller, run `pcd principals plan`. It re-reads the mounted file
  and prints what the next start would change, without changing anything.

The plan is logged as `principals.change`, `principals.key` and
`principals.admission_map` events. They carry names, IDs, actions and target
locations, never tokens.

GitOps setup for a new environment:

1. Commit the principal file as a ConfigMap and mount it into the controller.
2. Set `POCKETCODER_PRINCIPALS_FILE` to the mounted path.
3. Grant the controller's service account `get`, `create` and `patch` on the
   target Secrets in the consumer namespaces.
4. Render the admission map with `pcd principals admission-map` into the
   admission hook's config, or mount the `admission_map` target.
5. Deploy. The consumer starts once its Secret exists; the admission hook does not
   wait for the controller.

See [rotating machine keys](security.md#rotating-machine-keys) for keys outside
the principal file.

## Helm chart

`deploy/helm/pocketcoder` installs the controller with values only. It is
versioned with each release, published to `oci://ghcr.io/pufflyai/charts/pocketcoder`
and signed with build provenance (`gh attestation verify`).

```sh
kubectl create secret generic pocketcoder-database --from-literal=database-url='postgres://...'
kubectl create secret generic pocketcoder-keys --from-literal=auth-pepper="$(openssl rand -base64 32)"
helm install pocketcoder oci://ghcr.io/pufflyai/charts/pocketcoder --version <release> \
  --set image.repository=ghcr.io/pufflyai/pocketcoder/server --set image.digest=sha256:... \
  --set store.database.urlSecret.name=pocketcoder-database --set keys.secretName=pocketcoder-keys
```

- **Store.** PostgreSQL by default: `store.database.urlSecret`, `store.database.schema`
  and an optional CA bundle (`store.database.caConfigMap`). An init container runs
  `pcd db migrate` before the controller starts. `store.kind: pglite` keeps the
  embedded database on the data volume instead.
- **Keys.** `keys.secretName` holds `auth-pepper` and optional `event-signing-key`
  and `secret-key`. Keep the pepper of an upgraded database.
- **Volumes.** A data volume (controller files and checkpoint archives) and a
  journal volume. Both are kept when the release is uninstalled.
- **Probes and Services.** Liveness uses `/livez`, readiness `/readyz`. The
  `pocketcoder-server-live` and `pocketcoder-agent` Services include pods that are
  not ready, so bootstrap jobs, admission hooks and reconnecting workspaces work
  during an admission outage (see [health probes](#health-probes)).
- **Workspaces.** `workspace.namespace`, `runtimeClassName`, `nodeSelector` and
  `tolerations`; the chart creates the workspace service account (no API token)
  and the controller's namespaced RBAC.
- **E2B workspaces.** `driver: e2b` runs workspaces as Firecracker VMs on a
  private self-hosted E2B installation instead of as Jobs. Set `e2b.apiUrl`,
  `e2b.sandboxUrl`, `e2b.namespace`, `e2b.apiKeySecret` (the team key, mounted
  only into the controller), `e2b.workloadLimits` and `e2b.inputStorage`. VMs
  are outside the cluster network, so the agent Service gets one fixed address,
  `e2b.agentClusterIP`. Allow only that address in the orchestrators'
  `ALLOW_SANDBOX_INTERNAL_CIDRS`. With `networkPolicy.enabled`, only
  `e2b.workerCidrs` may reach the agent port. The chart then creates no workspace
  service account, and the controller Role only manages principal key Secrets.
  See [E2B on Kubernetes workers](../deploy/e2b-kubernetes/README.md#pocketcoder-in-the-same-cluster).
- **Principals.** `principals.config` is the [principal file](#gitops-bootstrap);
  `launchPolicy` wires an external admission hook.
- **Extension points.** `sidecars`, `initContainers`, `extraEnv`, `extraVolumes`,
  `extraVolumeMounts`, `networkPolicy.ingress`, pod labels and annotations. A
  consumer can add its own accounting sidecar with values, without a fork.

`bun run example:e2e:kubernetes-helm` installs the chart on a local kind cluster
against an in-cluster PostgreSQL and runs an echo workspace through it.

### Install the controller, Rivet and E2B together

Use a private Kubernetes cluster with ordinary nodes for the controller and
Rivet, and x86_64 KVM nodes for E2B workspaces. One ordinary control node and
one KVM worker are enough for a test. Label the E2B control node
`e2b.dev/role=control` and every KVM worker `e2b.dev/role=worker`. See the
[E2B node and disk setup](../deploy/e2b-kubernetes/README.md#install). Prepare
the nodes, the `e2b` namespace, and its `e2b-api` and `e2b-storage` Secrets.
The Helm release applies the E2B resources.

Create the release namespace before the install. In that namespace, prepare the PostgreSQL URL and controller key Secrets
described above. Create the Rivet admin Secret from a trusted host:

```sh
openssl rand -hex 32 | tr -d '\n' |
  kubectl -n pocketcoder create secret generic rivet-engine-admin --from-file=token=/dev/stdin
```

Use the `pocketcoder-stack` OCI chart. In `deployment-values.yaml`, set the
digest-pinned controller image, the PostgreSQL and controller key Secret
names, and values for both runtimes. This example uses the Service and pod
address ranges from k3s on Google Cloud:

```yaml
e2b:
  apiUrl: http://10.0.0.3:3000
  sandboxUrl: http://10.0.0.3:3002
  namespace: pocketcoder
  agentClusterIP: 10.43.200.81
  workerCidrs: [10.42.1.0/31]
  workloadLimits: { ... }
  inputStorage: { root: /var/lib/pocketcoder/data/inputs, ... }
rivet:
  workerNamespace: pocketcoder
stack:
  rivetOperatorImage: registry.example/operator@sha256:<digest>
  rivetWorkerImage: ghcr.io/pufflyai/pocketcoder/rivet-worker@sha256:<digest>
  rivetWorkers: 1
```

Use the E2B control node's private IP. Choose an unused agent IP from your
Service range and add the source CIDR of each E2B worker. Keep the input and
projection roots under `/var/lib/pocketcoder/data`. Use a default block StorageClass
for the cluster. Build the operator image from `deploy/rivet/worker`. Use the
released `rivet-worker` image for agents. The Engine uses one block volume
and its workers can spread across ordinary nodes. Each KVM node runs one E2B
orchestrator.

```sh
helm upgrade --install pocketcoder oci://ghcr.io/pufflyai/charts/pocketcoder-stack \
  --version <release> -n pocketcoder --values ./deployment-values.yaml --wait --wait-for-jobs --timeout 20m
helm test pocketcoder -n pocketcoder
```

The controller waits for a job in the E2B namespace to read the seed on the
control node and fill the controller's E2B team key Secret. A fresh seed
requires rerunning the Helm upgrade to refresh that Secret. The Rivet
operator creates and rotates its worker and client tokens. Only the
agent listener opens to E2B VMs on its fixed Service IP. Rivet runs in the
release namespace so its operator can rotate the client token there. Workspaces
authenticate with short-lived workspace credentials. Rivet workers have no
Kubernetes service account token and their private network access is limited
to DNS, the Engine and the agent port. The API accepts clients in the
release namespace. Add your ingress controller or other trusted clients
under `networkPolicy.ingress` and give them access to port `http`.

Before admitting traffic, run an `agent` template on Rivet and a `workload`
template on E2B through the same controller. Build the E2B template before
launching it, and verify that each KVM worker can run it. Follow the
[E2B worker checks](../deploy/e2b-kubernetes/README.md#install) and the
[Rivet checks](rivet-engine.md#check).

Before upgrading, snapshot PostgreSQL and the persistent controller, Rivet and
E2B data. Take a database snapshot through your PostgreSQL provider and follow
its restore procedure to verify it. Back up the controller and Engine volumes
and snapshot the disk that holds `/var/lib/e2b/data` on the control node after
pausing E2B writes. Record the current image digests, chart and values with
the snapshots.
Read the [Rivet upgrade steps](rivet-engine.md#restart-and-upgrade) before
changing the Engine. Use a release with additive database migrations.
Render the new chart with the existing values and check the manifests
before running the Helm command. The controller applies
migrations before startup and rejects invalid settings. Repeat the two-runtime
check before admitting traffic.

For an installation that already owns E2B or Rivet resources through a different
release or through Kustomize, install the stack in a fresh cluster. Retain the
original database, journal, controller keys, principal configuration, issuers,
profiles and templates in the migration plan. Verify the new installation with
a copy of the state before moving clients.

## Data folder

`POCKETCODER_DIR` defaults to `./pc_data`. With PGlite, the server stores the database in its `db/`
subdirectory, with the fixed `pocketcoder` schema. Use local disk or a block
volume, never NFS or EFS. In a container, mount a private volume at `/pc_data`.
Do not mount this folder into workspaces.

The process holds a kernel lock on `LOCK` before opening the database. A second
process fails with "data folder is in use". The operating system releases the
lock when the process dies. Keep the lock file in place; its PID is not a lock.
Only one controller may use a data folder. Kubernetes must fence a failed node
before moving its block volume; `ReadWriteOnce` does not provide a writer lock.

First start loads the bundled, migrated seed into a staging folder, syncs it to
disk and publishes it atomically. Startup checks the embedded migration history
and applies pending migrations in one transaction. Unknown histories, gaps and
checksum drift stop startup. Schema changes require `bun run db:generate`;
`bun run db:seed` rebuilds the seed and embedded SQL registry.

`recovery/` holds managed sessions' saved files: one archive per recovery point,
at most 512 MiB and 100,000 files each, two kept per open session. Size the volume for
your active sessions. `pcd backup` does not include these archives. After a
restore, a session without its archive continues from its history alone until
its next completed turn saves a new point.

Local principal, key and template database commands take the same folder lock.
Run them while the server is stopped. Keep the auth pepper stable across restarts.
Use `pcd backup create --out <file>` on the running server to capture the database,
keys and checkpoint archives at one point in time (see [getting started](getting-started.md#back-up-the-controller)).
Copying files from a running server is not a consistent backup. Keep the deletion journal
(`POCKETCODER_JOURNAL_DIR`) outside every backup; `pcd backup restore` and `pcd recovery complete`
replay it so a restore cannot revive deleted data.

## Configuration reference

| Variable | Default | Purpose |
|----------|---------|---------|
| `POCKETCODER_STORE` | `postgres` with a database URL, else `pglite` | Store driver: `postgres` or `pglite` |
| `POCKETCODER_DATABASE_URL` | none | PostgreSQL connection URL; selects the PostgreSQL store |
| `POCKETCODER_DATABASE_SCHEMA` | `pocketcoder` | PostgreSQL schema for all PocketCoder tables |
| `POCKETCODER_DIR` | `./pc_data` | Private controller folder; with PGlite it also holds the database |
| `POCKETCODER_JOURNAL_DIR` | PGlite: folder recorded in the database, else `<POCKETCODER_DIR>-journal`; PostgreSQL: required | Deletion journal outside the data folder; restores replay it |
| `POCKETCODER_AUTH_PEPPER` | PGlite: generated key bundle; PostgreSQL: required | Keyed digest secret for machine keys and registration secrets |
| `POCKETCODER_EVENT_SIGNING_KEY` | pepper | HMAC key for lifecycle event signatures |
| `POCKETCODER_EVENT_SINK_URL` | none | Callback URL for signed lifecycle events |
| `POCKETCODER_EGRESS_IMAGE` | required for restricted templates | Separately published `pocketcoder-egress` image as an immutable `repo@sha256:...` reference |
| `POCKETCODER_TEMPLATE_DIR` | none | Directory of reviewed template manifests |
| `POCKETCODER_PRINCIPALS_FILE` | none | Principal file read at startup; see [GitOps bootstrap](#gitops-bootstrap) |
| `POCKETCODER_PRINCIPALS_DRY_RUN` | `false` | `true` logs the principal plan and applies nothing |
| `POCKETCODER_HOST` / `POCKETCODER_PORT` | `127.0.0.1` / `8090` | Listen address |
| `POCKETCODER_AGENT_HTTP` | `0.0.0.0:8091` | Separate agent listener |
| `POCKETCODER_WORKSPACE_SERVER_URL` | `http://host.docker.internal:8091` | Agent origin reachable from workspaces; Kubernetes uses the private `pocketcoder-agent` Service |
| `POCKETCODER_INPUT_DIR` | OS tempdir | Provider input files (must be host-shared when the server is containerized) |
| `POCKETCODER_E2B_API_URL` / `POCKETCODER_E2B_SANDBOX_URL` | required for `e2b` | Private self-hosted E2B control API and sandbox proxy origins |
| `POCKETCODER_E2B_API_KEY_FILE` | required for `e2b` | Controller-only file with the E2B team key |
| `POCKETCODER_E2B_NAMESPACE` | required for `e2b` | Unique installation name stored on each VM |
| `POCKETCODER_STORAGE_BACKEND` | `disabled` | `filesystem` for Docker or `controller-archive` for Kubernetes |
| `POCKETCODER_WORKSPACE_DATA_DIR` | required with storage | Docker filesystem adapter root |
| `POCKETCODER_CHECKPOINT_DIR` | required with storage | Private controller archive directory |
| `POCKETCODER_SECRET_PROVIDER` | `disabled` | `file` or `kubernetes` |
| `POCKETCODER_SECRET_ROOT` | required for file secrets | Deployment-owned local secret root |
| `POCKETCODER_KUBERNETES_NAMESPACE` | `default` | Namespace for Jobs and input Secrets |
| `POCKETCODER_KUBERNETES_SERVICE_ACCOUNT` | none | Service account assigned to workspace Jobs |
| `POCKETCODER_KUBERNETES_NODE_SELECTOR` | none | JSON object that selects nodes for workspace and warm-pool Jobs |
| `POCKETCODER_KUBERNETES_TOLERATIONS` | `[]` | JSON array of `NoSchedule` tolerations for workspace and warm-pool Jobs |
| `POCKETCODER_KUBERNETES_RUNTIME_CLASS` | none | Exact RuntimeClass for workspace and warm pods; no fallback |
| `POCKETCODER_MAX_RETAINED_BYTES` | `500Gi` | Global checkpoint quota |
| `POCKETCODER_MAX_RETAINED_BYTES_PER_PRINCIPAL` | `100Gi` | Per-principal checkpoint quota |
| `POCKETCODER_MAX_CHECKPOINTS_PER_PRINCIPAL` | `100` | Per-principal ready checkpoint count |
| `POCKETCODER_MAX_CHECKPOINT_FILES` | `1000000` | Measured files per checkpoint |
| `POCKETCODER_MAX_CHECKPOINT_OPERATIONS` | `4` | Concurrent durable checkpoint operations |
| `POCKETCODER_CONVERSATION_RETENTION` | template value | Replaces template conversation retention: a duration, or `until-deleted` |
| `POCKETCODER_MAX_CONVERSATION_RETENTION` | none | Caps template conversation retention |
| `POCKETCODER_MAX_ACTIVE_WORKSPACES` | `100` | Global concurrency limit |
| `POCKETCODER_MAX_ACTIVE_PER_PRINCIPAL` | `20` | Per-principal concurrency limit |
| `POCKETCODER_MAX_QUEUED_WORKSPACES` | `1000` | Durable queue bound |
| `POCKETCODER_SCHEDULER_INTERVAL_MS` | `1000` | Interval for the independent scheduling and execution reconciliation timers |
| `POCKETCODER_OUTBOX_INTERVAL_MS` | `1000` | Event delivery tick |
| `POCKETCODER_WARM_POOLS` | `[]` | Operator-only JSON array of stateless template pools |

## Health probes

The operator listener serves two unauthenticated probes:

| Probe | Answers 200 when | Use it for |
| --- | --- | --- |
| `GET /livez` | The process is up and serving HTTP | Liveness probes, bootstrap code and external hooks |
| `GET /readyz` | The controller is admitting work | Readiness probes and product traffic |

`/readyz` answers 503 and lists every check with its state (`ok`, `pending`,
`failed` or `disabled`), so the failing part is named; `reasons` says why when a
check can. The checks are `database`, `schema`, `reconciliation`, `coordinator`,
`execution-dispatch`, `cleanup`, `policy-reconciliation` and `shared-storage`.
`execution-dispatch` reports `failed` if the controller cannot scan pending execution
records, requests fail in more than one workspace for five minutes, or input
capacity stays blocked past its five-minute wait. One producer refusing or
failing its requests affects only those requests.
`policy-reconciliation` is the external admission hook set by
`POCKETCODER_LAUNCH_POLICY_URL`. It reads `failed` while the hook is down or
answers `provider-unavailable`. `shared-storage` checks Kubernetes shared input
storage every 15 seconds, from the claim, volume and isolation policy to a write
in its root. It reads `pending` until the first check passes and `failed` once
checks have failed for a minute, with the cause in `reasons` (for example an NFS
endpoint outside `storageCidrs`, or a stale handle after the NFS server changed).
Shorter outages keep the controller ready.

A launch that fails before the driver submits anything to the provider, such as
unusable shared storage, needs no cleanup. It is retried up to the launch attempt
limit and then fails with `launch_failed`, its cause in the failure log tail.
When a failed launch did reach the provider and cleanup cannot yet prove what
exists, cleanup is retried with a growing pause of up to five minutes. Once the
launch's registration window has closed and no Job, Pod or Secret labelled for the
workspace exists, absence is proven and the workspace settles, including workspaces
an earlier controller left terminating.

Readiness does not gate the API. Once `/livez` answers, every `/v1` route
answers too, including principal, key and other admin routes, and workspace and
conversation reads. While the admission hook is down:

- New launches are accepted and stay `queued` with `reason_code:
  admission_unavailable`. They still expire at their queue deadline. The next
  scheduler tick after the hook returns admits them, without a controller
  restart.
- Policy reconciliation stays fail-closed. A hook that is down, or answers
  `termination-unproven`, never counts as a release, and the controller keeps
  retrying. An unproven termination only holds that workspace's reservation:
  `/readyz` stays 200, so one stuck cleanup cannot take every other workspace
  out of service.

Bootstrap code, such as principal enrollment and key issuance, and external
hooks must wait on `/livez`, never on `/readyz`. Readiness waits on the hook, so
a hook that waits on readiness never starts.

An admission hook reads its configuration from `GET /v1/principals`. Each item
carries the principal `id`, `name`, `scopes` and allowed `templates`, which are
the fields the hook's launch requests refer to. The key needs
`principals:admin`. It only sees principals whose scopes and templates fit
within its own, so an `admin` key sees all of them.

A Kubernetes Service only routes to ready pods. The example manifest therefore
adds a second Service, `pocketcoder-server-live`, with
`publishNotReadyAddresses: true`. Point bootstrap jobs and the admission hook at
it, and keep product traffic on `pocketcoder-server`.

## Warm workspace pools

Warm pools are disabled unless `POCKETCODER_WARM_POOLS` names an eligible template. Each entry resolves to an exact immutable template digest during startup:

```sh
export POCKETCODER_WARM_POOLS='[{"template":"fixture-echo","version":"1.0.0","min_ready":1,"max_warm_age":"15m","miss_policy":"cold","wait_timeout":"5s"}]'
```

`min_ready` defaults to `1`, `max_warm_age` to `15m`, and `miss_policy` to `cold`. The optional `wait` policy leaves a miss queued only through `wait_timeout`, then falls back to cold provisioning. Startup rejects unknown/retired templates, duplicate digests, desired capacity above the global workspace limit, persistence mounts, and any `secretRef:` because Docker and Pod mounts cannot be added after creation.

Unbound providers contain only template identity and a single-use pool enrollment credential. Workspace identity, registration authority, source, and launch input arrive in memory after an atomic lease. Assigned providers are destroyed after one workspace and are never recycled. Use `pcd pools list` or `GET /v1/warm-pools` with an admin key to inspect inventory and counters.

## Operational notes

Kubernetes shared input projections and retained output allocations require an
explicit qualified deployment. See [shared Kubernetes storage](kubernetes-shared-storage.md)
for the PVC, network boundary, publisher and cleanup contract. The default
`controller-archive` backend continues to use disposable workspace storage.

- **One server replica** is the supported topology: workspaces survive server
  restarts, reconnect within their `disconnectGrace`, and state is reconciled
  against provider objects at startup.
- **Silent agents**: agents send a heartbeat every 15 seconds. The controller
  closes a control connection that sends nothing for 45 seconds, for example
  from a frozen or cut-off worker, and logs `closed after missed heartbeats`.
  The workspace then gets its normal `disconnectGrace`.
- **Rotation**: issue a new machine key, switch the caller, revoke the old
  one; old and new overlap safely.
- **Protocol upgrades are server-first**: the server accepts workspace
  protocol v1–v13, so deploy it before rolling new workspace images.
  Connected older supervisors keep the capabilities of their version:
  attachment staging requires explicit [trusted storage](input-storage.md). Terminal opens
  below v4 return `terminal.protocol_unsupported`, and streamed relay routes
  below v5 return `relay.streaming_unsupported` until the workspace image
  carries a newer supervisor. Later capabilities gate the same way: checkpoint
  restore v7, source credentials v8, runtime credentials v9, previews v10,
  screenshots v11, waiting runtimes v12, and execution dispatch v13.
- **Secrets**: never put provider/LLM credentials in templates or launch
  input. An LLM gateway (e.g. agentgateway) should remain the only credential
  boundary; env names that look like secrets are rejected unless they are
  `secretRef:` references. Any credential a workspace *can* read must be
  per-workspace and expire with it — never a shared or standing bearer
  ([security model](security.md)).
- **Backups**: checkpoints survive runtime removal but are not disaster recovery.
  `pcd backup create` captures the database, keys and controller checkpoint archives
  together for Docker and Kubernetes.
- **Retention**: the server sweeps expired ready checkpoints every minute.
  `pcd storage doctor|list-orphans|prune` provides explicit
  inventory and maintenance; unknown physical objects are reported and never
  auto-deleted.

The controller needs namespaced Pod patch permission to retain termination evidence, plus read-only Node identity access. Bind `pocketcoder-node-identity` to the controller ServiceAccount in the deployed namespace. Workspace ServiceAccounts have no API token. Missing evidence keeps cleanup and capacity release pending.

For GKE, set `POCKETCODER_GCE_DELETION_ZONE` to `project-id/zone` and grant the controller's workload identity only `compute.zoneOperations.list` for deletion lookup. The controller checks Google Compute operations when a suspended Job has a deleting, failed Pod without a container exit and the original Node is gone. It matches the original numeric GCE instance ID before saving the verified operation with the Job and Pod identities. Missing or incomplete operations keep cleanup pending. Without this setting an operator can still supply the deletion receipt file.

Set `POCKETCODER_GCE_DELETION_RECEIPTS_FILE` to an operator-controlled,
read-only file on the controller. Use a JSON array with one object per
verified deletion. Include `namespace`, `jobUid`, `podUid`, `nodeUid`,
`providerId` and the original Compute Engine `operation` object. Verify the
operation's numeric target ID against the original instance, including when
older records lack that ID. A reused VM name is insufficient. Restart the
controller after changing the file. Keep the file outside worker mounts.

This evidence can release workspace capacity. The manager's
[physical account purge](../packages/manager/purge.md) separately requires
container exits and the original nodes to be available. A deleted VM alone
cannot authorize account data deletion. Such a purge stays pending.

### Use both hosted runtimes

Configure [Rivet](rivet-engine.md#connect-pocketcoder) and [E2B](e2b-rivet.md)
on the same controller. Set `POCKETCODER_WORKSPACE_SERVER_URL` to an origin
both runtimes can reach. The controller detects each provider from its
connection settings, and each template kind determines where its work runs.
