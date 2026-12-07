---
name: run-tests-remotely
description: "Run a repository's tests on a pushed commit in an isolated PocketCoder workspace instead of this machine, and collect the result, log and artifacts. Use for the full test suite or another long test command when remote testing is available."
metadata:
  version: 0.2.0
---

Remote testing runs a test command as a CI job in its own isolated Linux workspace. The
workspace checks out one commit of the project's repository, runs the command, keeps the
log and the artifacts, and then ends.

The job only sees commits that are pushed to the repository the template names. It never
sees uncommitted edits.

## Check that it is available

```sh
pst pocketcoder.remote-testing status
```

`available: true` means you can use it. If it says `available: false`, run the tests locally
and tell the user the listed problems. Do not try to fix the setup yourself.

## Run the tests

Push your commit first, then from the repository root:

```sh
pst pocketcoder.remote-testing run --path "$(git rev-parse --show-toplevel)"
```

Without `--ref`, the run tests `HEAD` and refuses a working tree with uncommitted changes.
Pass `--ref <commit>` to test another pushed commit. `--command` replaces the configured test
command, and `--artifacts` names the paths to keep, separated by commas:

```sh
pst pocketcoder.remote-testing run --path "$(git rev-parse --show-toplevel)" --command "bun install --frozen-lockfile && bun run test:unit" --artifacts "test-results,coverage"
```

The job sees `origin/main` (or the configured base ref) at the same commit as your clone, so
`git merge-base origin/main HEAD` matches yours.

The run waits and prints JSON:

- `status`: `passed`, `failed`, `timed_out`, `canceled` or `error`, or `running` if the run
  is still running after five minutes of result polling. Then collect it with `runs show` (see below).
- `exitCode`: the command's exit code
- `tail`: the last 60 lines of the log
- `logPath`: the full log on this machine. Search it; do not print it whole.
- `artifacts`: each kept file with its digest and local `path`
- `mergeBase`: the merge base the job saw

The workspace is Linux x64. If the result differs from what you expect, read the log first.

## Long runs

Result polling lasts up to five minutes after the job starts. Add `--wait false` to return as soon as the job starts. Collect
the result later, even after the workspace has ended. Repeat `runs show` while it says
`running`:

```sh
pst pocketcoder.remote-testing runs show --run-id <runId>
```

`runs list` shows recent runs. `runs cancel --run-id <runId>` stops a run; its artifacts are
still kept. `runs show --run-id <runId> --refresh true` downloads the result again from the
controller.

Never put credentials in a command. The job has no access to your machine's credentials.
