# E2B workspaces with Rivet Sandbox Agent

Use `POCKETCODER_DRIVER=e2b` to run PocketCoder service templates in E2B.
PocketCoder keeps the template catalog, HTTP API, CLI, and conversation history.
Rivet runs the agent and sends structured events to the PocketCoder session
producer. The example uses Pi.

Each workspace gets a fresh E2B VM. A Docker process inside that VM runs the
digest-pinned workload image. This preserves the template's read-only root,
resource limits, and read-only input mount. The controller holds the E2B API key.
The workspace uses the usual expiring registration secret and model gateway
credential. E2B's public sandbox ports require a traffic token.

## Build the VM template and the Pi image

Run this from the repository root with `E2B_API_KEY` set in the operator's shell:

```sh
bun run --cwd packages/drivers template:e2b pocketcoder-docker-v1
bun build packages/supervisor/src/index.ts --target bun --outdir deploy/image/dist
docker build -f examples/harnesses/rivet/Dockerfile -t pocketcoder-rivet:dev .
```

Keep the template ID printed by the first command. The template has 4 CPUs and
4 GiB of RAM, of which the example workload can use 2 CPUs and 2 GiB. Use a
distinct versioned alias when you rebuild it.

Publish the workload image to a registry the sandbox can read without
credentials. Use its immutable registry digest. Read its runtime and adapter
digests from its installed workload descriptor:

```sh
docker run --rm --entrypoint cat pocketcoder-rivet:dev /opt/pocketcoder/workload.json
```

Render [rivet-pi.json](../examples/templates/rivet-pi.json) through the usual
[template render command](cli.md#templates). Set the image digest, the runtime
and adapter digests from that descriptor, the gateway URL and domain, and the
gateway's model ID. The gateway must implement OpenAI Chat Completions and accept
the workspace-scoped bearer issued by your deployment. See
[renewable credentials](runtime-credentials.md).

## Configure the controller

| Setting | Value |
| --- | --- |
| `POCKETCODER_DRIVER` | `e2b` |
| `E2B_API_KEY` | E2B project key in private controller configuration |
| `POCKETCODER_E2B_TEMPLATE` | The reviewed E2B template ID or versioned alias |
| `POCKETCODER_E2B_NAMESPACE` | A stable, unique installation name in the E2B project. Use lowercase letters, numbers, and hyphens |
| `POCKETCODER_WORKSPACE_SERVER_URL` | The agent listener's HTTPS origin reachable from E2B |
| `POCKETCODER_EGRESS_IMAGE` | The existing digest-pinned egress image for restricted templates |
| `POCKETCODER_INPUT_STORAGE` | Canonical input storage plus a bounded, controller-local projection directory |
| `POCKETCODER_WORKLOAD_LIMITS` | The deployment's limits for v1 workloads |
| `POCKETCODER_TEMPLATE_DIR` | The directory containing the rendered template |

Use the existing [input storage configuration](input-storage.md). On E2B, the
projection directory is local to the controller. The driver checks the remote
read-only mount and uploads every projection before dispatch. The Docker probe
image field is part of the common configuration and is unused by this driver.

Start the controller with a fresh data directory. Use the ordinary commands with your PocketCoder key:

```sh
pcd doctor --template rivet-pi
pcd workspaces create --template rivet-pi --wait
pcd workspaces chat --id "$workspace_id"
pcd workspaces cancel --id "$workspace_id"
```

This E2B driver supports fresh service workspaces and immutable input files.
Checkpoint storage, private image pulls, source checkout, warm pools, and finite
process templates need separate E2B support. The Pi example streams text and
tool events. Files in the sandbox leave with the workspace.
