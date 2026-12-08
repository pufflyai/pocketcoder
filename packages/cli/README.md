# `@pstdio/pocketcoder-cli`

The operator and diagnostics CLI for PocketCoder.

It gives operators one supported interface to run the server, manage database
state and access, validate templates, inspect workspaces, and diagnose a
deployment without writing control-plane API calls by hand.

## Install

pcd requires Node 22.19.0 or newer on Apple Silicon macOS, or on Linux on ARM64
or x64. Intel Macs are not supported. The package includes all three native
executables. Bun is not needed to run it.

```sh
bun add --global @pstdio/pocketcoder-cli
pcd --version
pcd --help
```

For commit-pinned candidate tarballs and standalone downloads, see the
[candidate installation guide](https://github.com/pufflyai/pocketcoder/blob/feature/pocketcoder-1-0/docs/candidate-installation.md).

Local administrative commands use `POCKETCODER_DIR` (default `./pc_data`)
while the server is stopped. Startup applies migrations automatically. Workspace and diagnostics commands use
`POCKETCODER_URL` and `POCKETCODER_KEY` or a
[saved device session](../../docs/cli.md#saved-device-sessions) from a hosted enrollment service.

The CLI automatically loads the nearest `.env` file without overriding values
already exported by the shell. Use `--workdir <directory>` to select another
project directory or `--env-file <path>` to load a specific file.

`pcd server start|status|stop` manages only the PocketCoder server process. It
does not build workspace images, generate templates, start a model gateway, or
initialize deployment prerequisites.

See the full [CLI reference](https://github.com/pufflyai/pocketcoder/blob/main/docs/cli.md).

## Git recipes

Use `pcd templates validate-git <url> <commit> <file.json>` to check a recipe
against the controller. Use `pcd templates publish-git <url> <commit> <file.json>`
to publish it, and `pcd templates list --json` to see its resolved revision.
The commit must be a full Git commit ID. See the [recipe guide](../../docs/git-recipes.md).

## Managed sessions

`pcd sessions` and `pcd profiles` use `POCKETCODER_URL` and `POCKETCODER_KEY` and print JSON.
The operator configures profiles and issuers in the principal file.

| Command | Purpose |
| --- | --- |
| `pcd profiles get --name` | Read a configured profile |
| `pcd sessions create --profile --owner [--group] [--session]` | Create a logical session |
| `pcd sessions list [--owner] [--state]` | List the principal's sessions |
| `pcd sessions get` / `resume` / `close --session` | Read, resume or close a session |
| `pcd sessions upload --session --file` | Upload one immutable input file |
| `pcd sessions submit --session --message [--input]` | Submit a request; its body is printed on stderr for replay |
| `pcd sessions request` / `collection --session --request` | Observe or collect one request |
| `pcd sessions cancel --session [--request]` | Cancel one request or all work in the session |
| `pcd sessions conversation --session [--after]` | Poll conversation changes |
| `pcd sessions history --session [--all]` | Retained history and its event cursor |
| `pcd sessions events --session [--after] [--count]` | Stream events as JSON lines |
| `pcd sessions exports` / `download` | List and download retained exports |
| `pcd sessions preview --session --name` | Open a local preview of current compute |

## Command layout

Each command lives under `src/commands/<resource>/<action>.ts`. The resource
registers its actions with yargs, and each action owns its options and handler.
This keeps help scoped to the selected resource or action and lets
`parseAsync()` run the command directly.
