# Self-hosted E2B workspaces with Rivet Sandbox Agent

Use E2B to run v1 `workload` templates for services and finite jobs on a private,
self-hosted E2B installation. PocketCoder keeps the template catalog, HTTP API,
CLI, SDK, and conversation history. Rivet Sandbox Agent runs the coding agent
and sends structured events to the PocketCoder session producer. The example
uses Pi.

Each workspace gets a fresh Firecracker VM. Docker runs inside the VM and starts
the digest-pinned workload image. This keeps the template's read-only root,
resource limits, read-only input mount, and egress companion. The VM image
already contains the workload images, so a launch never pulls from a registry.

Only the controller holds the E2B team key. Workspaces receive the usual
expiring registration secret and model gateway lease. Sandbox ports are private:
E2B's proxy requires a traffic token for every request.

To install both runtimes with the controller, use the
[combined Helm chart](deployment.md#install-the-controller-rivet-and-e2b-together).

## What you need

- A self-hosted E2B installation on x86_64 KVM workers, with its control API and
  sandbox proxy reachable from the controller. The reference is
  [E2B Embed](https://github.com/e2b-dev/runtime/tree/825e7fa31d93a64fc0b2456caa6c69d4c0ce1d47/embed).
  To spread sandboxes over several workers, and resume a paused sandbox on
  another worker, see [E2B on several Kubernetes workers](../deploy/e2b-kubernetes/README.md).
- The team API key from that installation in a file only the controller can read.
- The controller's agent listener on an origin that the VMs can reach. Keep it on
  the private network that also carries E2B traffic, as with the Kubernetes
  driver's agent Service. Use HTTPS if that path crosses a network you do not control.
  E2B blocks every private address range from inside its VMs. On each E2B
  orchestrator, set `ALLOW_SANDBOX_INTERNAL_CIDRS` to the listener's address
  only, for example `10.0.0.5/32`. A wider range would let every VM on that
  node reach other private hosts.
- A model gateway that implements OpenAI Chat Completions and accepts the
  workspace-scoped bearer issued by your deployment. See
  [renewable credentials](runtime-credentials.md).

## Build the Pi image

```sh
bun build packages/supervisor/src/index.ts --target bun --outdir deploy/image/dist
docker build -f examples/harnesses/rivet/Dockerfile -t pocketcoder-rivet:dev .
```

Publish the image to a registry the E2B template builder can read without
credentials, and use its immutable registry digest. Read its runtime and adapter
digests from its installed workload descriptor:

```sh
docker run --rm --entrypoint cat pocketcoder-rivet:dev /opt/pocketcoder/workload.json
```

Render [rivet-pi.json](../examples/templates/rivet-pi.json) through the usual
[template render command](cli.md#templates). Set the image digest, the runtime
and adapter digests, the gateway URL and domain, and the gateway's model ID.

## Build the VM template

Each rendered template needs one E2B build. The build installs a pinned Docker
release on a pinned Ubuntu base and loads the workload image, plus the egress
image for restricted templates. Run it once per rendered template, with the same
settings as the controller:

```sh
POCKETCODER_E2B_API_URL=http://e2b-api.internal:3000 \
POCKETCODER_E2B_API_KEY_FILE=/etc/pocketcoder/e2b-team-key \
POCKETCODER_EGRESS_IMAGE=ghcr.io/example/pocketcoder/egress@sha256:... \
  bun run --cwd packages/drivers template:e2b /path/to/rivet-pi.json
```

The command prints the build alias, such as `pocketcoder-3f0c…`. The alias is a
hash of the recipe, the images, and the VM size, so rebuilding the same template
is a no-op. A launch whose build is missing fails before any VM is created and
names this command. For inline templates, PocketCoder looks up the current build
under the alias and starts the VM using that build's ID. [Git recipes](git-recipes.md)
record the build at publication and launch through its build-specific tag.
The VM gets the following resources.

- the workload's CPU limit rounded up to an even number, because E2B accepts
  only 1 or an even number of vCPUs;
- 1 GiB more memory than the workload limit (plus the engine's memory for a
  [job with a container engine](#a-container-engine-for-ci-jobs));
- the E2B team's disk size (`disk_mb`) plus the image. E2B fixes the disk when it
  builds the VM image, and the pinned release ignores a build's own free-disk
  request, so every template of the team gets the same disk.

A fresh E2B Embed install allows 512 MiB disks and 1-hour sandboxes, which is
too small for PocketCoder. The [multi-worker install](../deploy/e2b-kubernetes/README.md#vm-size)
sets the team's limits from its `e2b-limits` ConfigMap. On another install,
raise them in E2B's `tiers`, `default_limits` and `project_limits` tables:

- `disk_mb` must hold the largest checkout, its outputs and any container
  engine's images; `max_disk_size_mb` must fit `disk_mb` plus the images.
  Otherwise the build or the job fails, for example with `no space left on device`.
- `max_ram_mb` must cover the largest VM, and the workers' hugepage pool must
  hold it. Otherwise the launch fails with `memory pool is too small`.
- `max_length_hours` must cover the longest `maxAge` in your templates, plus
  `finalizationSeconds` for a finite process template. Otherwise E2B refuses the
  launch with `Timeout cannot be greater than 1 hours`, and the workspace fails
  with `launch_failed`.

## Configure the controller

| Setting | Value |
| --- | --- |
| `POCKETCODER_E2B_API_URL` | Origin of the private E2B control API |
| `POCKETCODER_E2B_SANDBOX_URL` | Origin of the private E2B sandbox proxy |
| `POCKETCODER_E2B_API_KEY_FILE` | File containing the E2B team key, readable only by the controller |
| `POCKETCODER_E2B_NAMESPACE` | A stable, unique installation name in the E2B team. Use lowercase letters, numbers, and hyphens |
| `POCKETCODER_WORKSPACE_SERVER_URL` | The agent listener's origin reachable from the VMs |
| `POCKETCODER_EGRESS_IMAGE` | The digest-pinned egress image for restricted templates |
| `POCKETCODER_INPUT_STORAGE` | Canonical input storage plus a bounded, controller-local projection directory |
| `POCKETCODER_WORKLOAD_LIMITS` | The deployment's limits for v1 workloads |
| `POCKETCODER_TEMPLATE_DIR` | The directory containing the rendered template |
| `POCKETCODER_STORAGE_BACKEND` | `disabled`, or `filesystem` to run [CI jobs](#ci-jobs) |
| `POCKETCODER_WORKSPACE_DATA_DIR`, `POCKETCODER_CHECKPOINT_DIR` | Two separate controller folders, required with `filesystem` |

Use the existing [input storage configuration](input-storage.md). On E2B, the
projection directory is local to the controller. The driver checks the VM's
read-only mount and uploads every projection before dispatch.

For a restricted template, the VM also denies all outbound traffic except the
controller's agent host and the template's allowed domains. The egress companion
still enforces ports and audits each connection.

Start the controller with a fresh data folder, then use the ordinary commands
with your PocketCoder key:

```sh
pcd doctor --template rivet-pi
pcd workspaces create --template rivet-pi --wait
pcd workspaces chat --id "$workspace_id"
pcd workspaces cancel --id "$workspace_id"
```

## Connect the Helm controller to both runtimes

With the chart's E2B settings in place, configure the existing [Rivet
Engine](rivet-engine.md) and its worker pool on the same controller:

```yaml
driver: e2b
rivet:
  enabled: true
  endpoint: http://rivet-engine.rivet.svc:6420
  namespace: default
  pool: default
  workerNamespace: rivet
  tokenSecret:
    name: rivet-client-token
    key: token
```

Project the rotating Rivet client token into a Secret in the controller's
namespace. The chart mounts it in the server container. Allow the controller
to call the Engine on TCP port 6420 and allow Rivet workers to reach the
controller's agent Service. The reference Rivet policies allow chart pods
labeled `app.kubernetes.io/name: pocketcoder-server` in the `pocketcoder`
namespace, with an agent port of 7081. Update those policies if your install
uses a different namespace or port. The agent Service address must also
be reachable from the E2B VMs.

## Managed sessions

Managed session profiles work on E2B without changes. Point a profile at the
rendered Rivet template; see [managed consumers](managed-consumers.md). Accepted
requests, conversation history, attachments and generated files stay on the
controller, so they outlive any VM. When compute is replaced, the next turn
starts a new agent process and replays the stored history to it.

Rivet runs each conversation in `/workspace/<session ID>` and saves that
directory after every completed turn. A new VM starts the conversation from its
last saved turn. See [session files](managed-runtime.md#session-files).
`bun run example:e2e:e2b-recovery-points --image <Rivet image@sha256:...>`
checks this on a live installation: it removes the VM after two turns and
reads the saved file on the new one.

When a whole E2B worker is lost, E2B keeps reporting its VMs as running until
the worker leaves service discovery. On Kubernetes, the dead worker's
orchestrator pod stays `Running`, so delete the worker's Node
(`kubectl delete node <worker>`). E2B then drops its VMs, and each session's next
turn continues on another worker from its last saved turn. With `--worker-loss`,
the check above waits for you to do this instead of removing the VM itself.

A controller restart leaves the VMs running. Their supervisors reconnect, and a
request that was running settles once, with the outcome the VM reports.
`bun run example:e2e:e2b-controller-restart --image <Rivet image@sha256:...>`
checks this on a live installation. It covers a turn after a restart, a retried
request ID, a command running during a restart, and a queued turn after a cancel.
Use `--cancel-repeats 10` to run the cancel check ten times on that VM. Pass
`--keep-failed-vms` to keep this check's VMs available for inspection on failure.
The command prints their IDs. E2B removes them when their deadlines expire.

To return a generated file, the agent runs `pocketcoder-supervisor session
publish-file`, as with native Pi. The Rivet image ships that command, and the
example template declares `/workspace` as its output root. See
[publish a generated file](managed-session-work.md#publish-a-generated-file).

## Website previews

Previews work on E2B as on Docker and Kubernetes. The browser talks only to the
controller's preview origin. The controller relays each request and WebSocket
over the workspace's own connection, so no VM port is published and the E2B
proxy is not involved. See [preview and display sessions](api.md#preview-and-display-sessions).

Declare the app as a template service next to the session service, and name
its port in `previews`:

```json
"services": {
  "web": {
    "baseUrl": "http://127.0.0.1:3000",
    "required": false,
    "healthPath": "/",
    "routes": [{ "method": "GET", "path": "/" }],
    "process": { "command": ["npm", "run", "dev"] }
  }
},
"previews": { "web": { "port": 3000 } }
```

The service starts with the VM. `required: false` keeps the workspace usable
while the app starts or after it stops. Local sessions last at most one
hour. Hosted links and sessions last up to their [grant expiry](preview-grants.md).
Access ends on key expiry, grant revocation, the workspace deadline or when
the workspace or VM ends. A replacement VM is a new workspace
generation: open a new preview for it.

`bun run example:e2e:e2b-preview --image <Rivet image@sha256:...>` checks this on
a live installation. It loads a page, its CSS and a reload WebSocket through
the preview origin, and checks that the app never receives a PocketCoder
credential. It also checks that another tenant gets 404, that the preview ends
with a short-lived opening key (401) and that it closes when its VM is lost
(409).

## CI jobs

A finite process template runs one command per workspace and reports its exit
code. Each path in an operation's `outputRoots` is an output folder. The job
writes its results there, and they stay readable as exports after the VM is
gone. See [workload templates](templates.md), [finite exports](finite-exports.md)
and the [finite process fixture](../examples/workloads/finite-process.json).

Set `POCKETCODER_STORAGE_BACKEND=filesystem` on the controller. The Helm chart
does this for `driver: e2b` and keeps the folders on its data volume. With
`disabled`, a finite process launch fails with
`workspace.persistence_not_enabled`.

How the outputs leave the VM:

1. At launch, each output folder is an empty folder inside the VM, mounted into
   the workload container. Nothing on the controller is mounted into the VM.
2. When the job ends, is canceled or reaches its deadline, the controller stops
   the workload container, giving it `terminateGrace` to exit. Then it copies
   the output folders into its own storage and removes the VM.
3. The controller publishes the copied files as the job's exports, as on Docker
   and Kubernetes.

At launch, the controller marks each output folder as not yet copied, and a
finished copy clears the mark. If the VM is gone before a copy finished, the
mark stays and the export reports `outputs_lost` instead of an empty, complete
result. A copy that finished earlier always wins over a later stop that finds no
VM.

The job's files are untrusted. The copy takes only regular files and folders.
Links, devices, pipes and hard-linked files are left out, and the export reports
`unsafe_file`. Files past the template's `exportBytes` or `exportFiles` are left
out, and the export reports `export_limit`. The copy never follows a link, and
it writes only inside the workspace's own storage folder. The controller keeps
that folder in its own database, so it never trusts a path from the VM. A
restarted controller copies the outputs the same way.

The VM lives until the workspace deadline plus `finalizationSeconds`. This gives
the controller time to copy the outputs of a job that reached its deadline.

The image needs a `workload.json` that declares a `pocketcoder.process/v1`
adapter, as `packages/server/src/testing/finite-image-fixture.ts` shows. A job
then runs like this with the low-level executions API:

```sh
# Start a workspace from a finite process template and wait until it is ready.
pcd workspaces create --template ci-job --wait
# Read its runtime, then POST its acceptance to /v1/workspaces/{id}/executions.
# GET /v1/workspaces/{id}/executions/{request_id} reports the exit code, and its
# `collection` lists the exports: GET /v1/workspaces/{id}/exports/{object_id}/content.
```

`bun run example:e2e:e2b-ci-job --image <Rivet image@sha256:...> --registry
<registry>` checks this on a live installation. It builds a small CI image
(Bun, Git and the supervisor), then runs four jobs at once, each in its own VM:
one passes, one exits with code 3, one runs past a 90-second deadline and one is
canceled. It checks each exit code and that each job's report is still readable
after its VM is gone.

## A container engine for CI jobs

A CI job whose tests start containers (`docker run`, `docker compose`) can ask
for its own Docker engine. Set `containerEngine` in a `finite-process` template
with unrestricted networking, and use an image that ships the Docker CLI and
Compose plugin and declares the `docker-client` runtime capability:

```json
"containerEngine": { "memory": "4Gi" }
```

At launch, before the job starts, the driver starts the engine in the job's VM:

- a privileged `docker:dind` container on the VM's own Docker, from an image the
  VM template already holds, limited to `containerEngine.memory`;
- its data on the VM disk, and its socket in a VM folder that is mounted into
  the job at `/run/pocketcoder/engine`. `DOCKER_HOST` points at it, and the
  socket's group is the job's group, so the job's non-root user can use it;
- the job's checkout and output folders mounted into the engine at the same
  paths as in the job, so `docker run -v "$PWD:/repo"` and Compose bind mounts
  see the job's files;
- the job shares the engine's network, so a port that a nested container
  publishes is on the job's `localhost`, as on a CI runner.

At stop, the driver stops the job, then removes the engine with its containers,
then copies the outputs. Everything else the engine holds ends with the VM.

Limits:

- The engine's privilege makes the job root in its VM. The VM is the boundary;
  see [security](security.md#container-engines-for-ci-jobs).
- Only the job's mounted folders are shared with the engine. Files in the image
  or in memory-backed paths (such as `/tmp`) are not visible to nested
  containers at the same path. Point `TMPDIR` at the checkout.
- The engine and the job share the VM disk. There is no separate quota; the
  team's `disk_mb` sets the size.
- Nested containers pull their images from public registries over the VM's
  network when the job runs. There are no registry credentials.
- Docker and Kubernetes refuse a template with `containerEngine`.

## Limits

This driver supports fresh service workspaces, finite process templates (with an
optional container engine) and immutable input files. A workspace can start from a private Git revision; see
[private source setup](private-source.md#versioned-v1-templates). Its checkout
lives in a folder inside the VM. Workspace checkpoints, private image pulls,
warm pools and mounted secrets are not supported yet. If a VM is lost before the controller stops it, its
output files are lost too. The export then has no files, reports
`outputs_lost` and is `lost`, even when the job had already exited. Managed sessions save only their
session directory; other files in the VM leave with it. A canceled turn gives Pi
three seconds to stop its model call, then retires that conversation's agent
process. The next turn starts a new process from the completed history.
