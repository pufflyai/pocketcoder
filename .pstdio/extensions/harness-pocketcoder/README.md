# PocketCoder harness

This private harness belongs to the PocketCoder repository. Its maintained
source lives in `.pstdio/extensions/harness-pocketcoder`, with repo scope.
It is available only in this linked project and has no user-wide install.

The harness owns text and file turns, cancellation, reconnect, and conversation
rendering. The Lab owns instances, machines, and session bindings. Both use the
existing host-side connection files under
`~/.local/share/pocketcoder-pstdio/<project-id>/`.

The harness ID is `pocketcoder.harness-pocketcoder.harness.agent`.
The workspace provider stays `pocketcoder.pocketcoder.workspace-type.machine`.

From a linked checkout using Prompt Studio extension API 0.6.3, run
`pst extensions add .pstdio/extensions/harness-pocketcoder` and enable it for
the project. The Lab's **Connect to agent** action opens the harness.

The harness reads the host's current operator key. If that key expires, the
harness issues its own limited key and saves it in `harness.json` in the same
private instance folder. The bootstrap key is revoked after issuance.

Run `bun run test:extensions` from the repository root for integration tests.
