# Remote Testing

Run a repository's tests on a pushed commit in an isolated PocketCoder workspace instead of
this machine. Agents get the same commands and the `run-tests-remotely` skill.

Each run creates one workspace from the operator's `remote-tests` CI template. The
workspace checks out the exact commit from the template's repository, runs the test
command once, and ends. The result, the full log and the named artifacts stay with the
controller after the workspace is gone, so a client can collect them again later.

Requires extension API 0.6.3 (Prompt Studio 0.50.1). The SDK is pinned to 0.50.1.

## Install

The extension bundles PocketCoder's private contracts package, so install the built copy:

```sh
bun install
bun run --cwd .pstdio/extensions/remote-testing build
pst extensions add "$(pwd)/.pstdio/extensions/remote-testing/dist" --name remote-testing
pst extensions check
```

Run these from this repository. The extension installs for your user, so every project can
use it once its settings are filled in.

## Set up

The operator publishes the `remote-tests` template (see
[`examples/e2e/remote-tests-template.ts`](../../../examples/e2e/remote-tests-template.ts)).
Its repository must answer only expiring workspace checkout leases; set the template's
`credentialPolicy` for a private repository. See [docs/e2b-rivet.md](../../../docs/e2b-rivet.md).

In **Settings → Project → Extensions → Remote Testing**:

1. Configure the **PocketCoder remote tests** connection with the controller URL and an
   expiring key limited to the template. The key needs `templates:read`,
   `workspaces:create`, `workspaces:read`, `workspaces:cancel`, `services:relay`,
   `logs:read` and `outputs:read`. Prompt Studio keeps the key; it never reaches settings,
   the repository or a workspace.
2. Set **Template version** to the published version.
3. Set **Test command**, **Artifacts** and **Base ref** if the defaults do not fit.

Check the setup:

```sh
pst pocketcoder.remote-testing status
```

## Use

```sh
pst pocketcoder.remote-testing run --path "$(git rev-parse --show-toplevel)" [--ref <commit>] [--command "<cmd>"] [--artifacts "a,b"] [--timeout-minutes 60] [--wait false]
pst pocketcoder.remote-testing runs list
pst pocketcoder.remote-testing runs show --run-id <id> [--refresh true]
pst pocketcoder.remote-testing runs cancel --run-id <id>
```

- Without `--ref`, the run tests `HEAD` and refuses uncommitted changes. The commit must be
  pushed to the template's repository.
- The job sees the base ref (default `origin/main`) at the same commit as this clone, so
  `git merge-base` gives the same answer in the job.
- The command runs under `timeout`. At the limit it is stopped and the run is `timed_out`.
  A cancel stops the command; the runner still copies the artifacts.
- `status` is `passed`, `failed`, `timed_out`, `canceled` or `error`. A command waits at most
  five minutes, because Prompt Studio ends a CLI command after about six. A longer run reports
  `running` with its log so far; `runs show` picks it up again.
- Logs and artifacts are saved under
  `.pstdio/extension-storage/pocketcoder.remote-testing/runs/<run id>/`. Each artifact's
  digest is checked against the controller's digest before it is saved.
- The job also keeps its full log as the `outputs/job.log` artifact, because the
  controller's live log stops at 10 MiB per workspace.

## Limits

- Workspaces are Linux x64 (E2B Firecracker VMs). There is no arm64, macOS or Windows target.
- The job runs as an unprivileged user. Suites that need Docker run only when the operator's
  template gives the job its own engine (`containerEngine`, E2B only; see
  [docs/e2b-rivet.md](../../../docs/e2b-rivet.md#a-container-engine-for-ci-jobs)). `DOCKER_HOST`
  then points at it, and the checkout is at the same path for the engine.
- Artifacts are limited by the template's export limits (size and file count) and kept for
  its export retention time.

## Develop

```sh
bun run --cwd .pstdio/extensions/remote-testing typecheck
bun test ./.pstdio/extensions/remote-testing
```

`src/runs.conformance.test.ts` runs real jobs on a local Docker controller and needs Docker
and `out/native/pocketcoder` (`bun run build:native`).
