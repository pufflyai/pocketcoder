# Upgrading from coder-lite

## Retained templates without a native harness

Historical template policies and workspace snapshots remain readable even when
they predate the native `harness` field. Reading them does not rewrite their
stored content or digest and does not invent a runtime. New alpha template
publication still requires a native harness; reading an old record does not
authorize its execution. Qualify controller upgrades with retained templates
and workspace snapshots as well as an empty database.

This is the complete public rename delta from coder-lite to PocketCoder. The
table is frozen through PocketCoder 0.9: no additional coder-lite names will be
renamed or removed before that release.

| coder-lite | PocketCoder |
|------------|-------------|
| `coder-lite` | `pocketcoder` |
| `CODER_LITE_*` environment variables | `POCKETCODER_*` |
| `coder-lite.dev/v1alpha1` | `pocketcoder.dev/v1alpha1` |
| `X-Coder-Lite-Signature` | `X-PocketCoder-Signature` |
| `/run/coder-lite/input` | `/run/pocketcoder/input` |
| `/opt/coder-lite/ctl.js` | `/opt/pocketcoder/cli/index.js` |
| `coder-lite-agent` binary | `pocketcoder-supervisor` |

Apply the rename in one pass across deployment scripts, Compose/Kubernetes
manifests, environment and secret names, template manifests, workspace images,
event signature verification, control-plane invocations, and backend adapters.
Do not mix old and new identifiers within one deployment.

After the replacement:

1. Pin the server image and every workspace image by digest.
2. Start the server with a supported data folder; migrations run on startup.
3. Validate every reviewed template.
4. Run `pcd doctor --template <production-template>`.
5. Confirm a signed event using `X-PocketCoder-Signature`.

`doctor: ok` now means a non-root workspace passed its declared in-memory path
write checks and completed a correlated request/response turn through the
relay. It is safe to remove image-side world-writable workarounds after all
deployed control planes contain the writable-memory ownership fix.

## Upgrade from 0.8.x on PostgreSQL

A 0.8.x PostgreSQL database upgrades in place. Keep the same database, schema and
auth pepper. You do not need a fresh controller, new principals or new keys.

1. Back up the database with your provider's tools.
   On Kubernetes, the new controller recovers the Job identities that 0.8 did
   not save (see [below](#kubernetes-providers-without-job-uids)).
2. Stop the 0.8.x controller.
3. Run the new release's migration with the existing settings:

   ```sh
   POCKETCODER_DATABASE_URL=... POCKETCODER_DATABASE_SCHEMA=pocketcoder pcd db migrate
   ```

   It applies the 0.9 migrations under an advisory lock. Then it converts the
   conversation history into documents, one workspace per transaction, and prints
   its progress. If it stops, run it again: it continues where it stopped, and a
   finished conversion changes nothing.
4. Start the 0.9 controller with `POCKETCODER_DATABASE_URL`, the same
   `POCKETCODER_AUTH_PEPPER`, and a new private volume for
   `POCKETCODER_JOURNAL_DIR` (see [deployment](deployment.md#store)).

What the upgrade does:

- **0.8.1 history.** 0.8.1 shipped `20261013125843_tiny_marvel_zombies`, which the
  0.9 chain does not contain. 0.9 has the same statements in
  `20261014100009_marvelous_praxagora`, plus two reason-code constraints. The
  migrator detects the 0.8.1 migration, applies only the two missing constraints
  and records `marvelous_praxagora` with its real hash. No shipped migration
  changes.
- **0.7.1 JSON.** 0.7.1 stored some JSON objects as text inside jsonb strings, and
  0.8.x decoded them on read. The upgrade decodes them once in place: template
  specs, workspace snapshots, metadata, storage and checkpoint references, and
  conversation metadata and identities.
- **Conversation history** becomes [conversation documents](api.md#durable-conversation-history).
  Turns with a request identity join the document of their conversation.
  Messages without one become a document of their workspace, flagged `legacy`
  (ADR 001 forbids made-up identities). The workspace history keeps its order.

What carries over:

| Carried over | Not carried over |
|---|---|
| Principals and machine keys (same pepper) | Old checkpoints on 0.8 storage such as `kubernetes-pvc`: restore and resume return `409 checkpoint.unsupported` |
| Templates and template status | Old workspaces do not resume; they stay readable |
| Admission state and queued workspaces | |
| Warm-pool configuration (from the environment) | |
| Conversation history and request receipts | |

**Custom tables.** Some consumers added their own tables to the `pocketcoder`
schema, for example through an admission migration patch. 0.9 does not read or
change them, but they share the schema's name space. Before upgrading, list them:

```sql
SELECT tablename FROM pg_tables WHERE schemaname = 'pocketcoder' ORDER BY tablename;
```

Compare the list with the tables of a scratch database that `pcd db migrate` just
created. Move every extra table to the consumer's own schema, or drop it once its
data is no longer needed.

PGlite data folders from 0.9 candidates open with the 0.9 release directly; their
history converts the first time the store opens. See the
[release checklist](release.md) for the rule that every release upgrades the
previous one in place.

### Kubernetes providers without Job UIDs

0.8 saved each Kubernetes Job by name only. The 0.9 driver needs the Job's
immutable UID to stop it and to prove that it stopped. On startup, before it
schedules any work, the controller recovers the UID for every active workspace
and warm runtime from the live Job. `pcd db migrate` does not check this.

The controller accepts the live Job when its name, owner label and template
digest match the saved reference. Job names come from the unique workspace or
warm-runtime ID, and every 0.9 launch saves its UID, so no other launch can own
that Job. A finished Job past its TTL still counts: the Pods' evidence finalizer
keeps it readable until cleanup has saved its termination proof.

If the Job is gone, or belongs to another owner or template, the controller logs
`provider identity for workspace <id> is unproved` and leaves that runtime as it
is. Its cleanup keeps failing and its capacity stays reserved; everything else
runs normally. Investigate with the cluster administrator. Do not invent a UID
or mark the workspace terminated without proving that its processes stopped.

## Alpha templates to canonical workloads

`pocketcoder.dev/v1` replaces the alpha `agent` versus `harness` split with pinned
adapters and operations. This is a new immutable format. There is no automatic
conversion, runtime inheritance, or compatibility wrapper. Author and build a new
manifest with a new version, explicit limits, actual image/runtime/adapter pins,
and reviewed credential slots. Validate and render it offline; publish it only
when the deployment has installed and qualified the required runtime profile.
The current alpha controller rejects the new format at publication/startup import.

The canonical schema rejects alpha fields such as `agent`, `harness` and
`checkpointHook`. Changing only `apiVersion` cannot migrate an alpha manifest.
Generic commands become process adapters; plain HTTP transport can use a service
profile without an agent. Native session producers use the service execution protocol.
Build-time configuration becomes immutable image/template content. Never convert a
standing secret into an environment literal; bind a versioned trusted credential
policy and deliver only workspace-scoped credentials that expire with the runtime.

Saved alpha snapshots without a format discriminator remain identified as
`pocketcoder.dev/v1alpha1`. `inspectTemplateSnapshot(snapshot, supportedFormats)`
returns an explicit supported/unsupported result without changing their content
or digest. Canonical snapshots store their format and full manifest and verify
that name, version and digest match. Unknown, invalid and unsupported snapshots
are rejected. A format result is not permission to run a profile: installed
producer/storage identities, capability checks and limits still apply.

Do not rewrite historical snapshots, retarget accepted file or execution references,
or reinterpret an old digest as the new format. Existing alpha runtimes continue
using their original contract. A restored runtime has a new workspace identity
and needs fresh inputs and authority under the later runtime gates. This ticket
introduces no database migration, production cutover or deployment qualification.

## Shipped workflows before the E2B cutover

PocketCoder is moving its runtime to self-hosted E2B VMs and Rivet agents
(PC-198). The HTTP API, SDK and CLI stay the shared interface. The new runtime is
a driver inside the same controller: `POCKETCODER_DRIVER=e2b` (PC-212, PR #187).
This section lists the shipped user operations, what they must keep doing, and
which ticket carries them to the new driver. PC-211 checks each relevant row with
fresh data on the release candidate in Google Cloud before any consumer moves.

**Baseline.** Released v0.15.4 at `0fd83c5b`: CLI `@pstdio/pocketcoder-cli`
0.15.4, SDK `@pstdio/pocketcoder-sdk` 0.11.1. The inventory's main baseline is v0.15.5 at
`9859e068`: CLI 0.15.5, SDK 0.11.1. Both have the same routes, OpenAPI document,
CLI commands, SDK methods, templates, extension commands, image roles, workflow
jobs and root test commands. The four commits between them change behavior, not
surfaces:

- `61078b70` (PC-218) finishes execution receipts while other workspaces start.
- `864f240e` schedules Kubernetes image probes on the workspace's node.
- `5f77deaf` (PC-219) restores image and storage qualification and refreshes the
  pinned base-image package indexes.
- `9859e068` versions the CLI to 0.15.5. The SDK is unchanged.

**Inventory.** Generate it from any checkout. Pass a running controller's OpenAPI
document to compare it with the source scan, and pass this file to list anything
the tables below do not name:

```sh
bun run inventory <checkout> --openapi http://127.0.0.1:8090/v1/openapi.json --check docs/migration.md
```

| Surface | v0.15.4 and v0.15.5 |
|---|---|
| Routes | 141: 76 public OpenAPI operations (the running document matches the scan), 23 plain controller routes, 21 admin-socket routes, 6 workspace agent routes, 15 manager routes |
| CLI commands | 81 (`pcd`, also installed as `pocketcoder`) |
| SDK | 22 resources, 83 methods |
| Templates | 8 example manifests |
| Extension commands | 44 (40 Lab, 4 Workspaces) |
| Image roles | `server`, `workspace`, `desktop`, `browser`, `egress`, `manager`, each for amd64 and arm64 |
| Workflows | 18 workflows, 54 jobs |
| Root test commands | 13 in `test:all`, plus separate live and end-to-end commands |

The route count leaves out `GET /v1/openapi.json`, which serves the document
itself.

**Candidate column.** "Same" means the same route, command or method on the
controller with `POCKETCODER_DRIVER=e2b`. "Store only" means the operation reads
or writes the controller's database and does not touch the driver. "E2B runs"
means PR #187 already runs the path: fresh service workspaces, input files, chat
and cancel. "E2B gap" names what the driver does not support yet. PR #187 has no
checkpoints, warm pools, source checkout, private image pulls, finite-process
templates or recovery on another worker. `pcd serve --driver` still offers only
`docker` and `kubernetes`; the e2b driver is chosen with the environment variable.

### Managed sessions

Consumer: a managed-session consumer (a chat backend using the public SDK) and
operators reading the same sessions with the CLI. Owner: PC-214, except previews.

| Operation | Old entry point | Expected outcome | Candidate | Owner | Named test |
|---|---|---|---|---|---|
| Open a chat | `POST /v1/sessions`, `client.sessions.create`, `pcd sessions create` | Creates the session for a profile, or replays it after a lost reply. No compute starts. | Same, store only | PC-214 | `packages/server/src/sessions/session-routes.test.ts` |
| List and read chats | `GET /v1/sessions`, `GET /v1/sessions/{sessionId}`, `client.sessions.list`, `client.sessions.get`, `pcd sessions list`, `pcd sessions get` | Lists the owner's sessions; open filter works. | Same, store only | PC-214 | `packages/server/src/sessions/session-routes.test.ts` |
| Check a profile | `GET /v1/session-profiles/{name}`, `client.profiles.get`, `pcd profiles get` | Returns the profile and its active template release. | Same, store only | PC-214 | `packages/server/src/sessions/session-routes.test.ts` |
| Attach a file | `PUT /v1/sessions/{sessionId}/inputs/{inputId}`, `GET /v1/sessions/{sessionId}/inputs/{inputId}`, `client.sessions.upload`, `client.files.put`, `client.files.get`, `pcd sessions upload`, `pcd sessions input` | Stores bytes once with size and SHA-256; same bytes replay, changed bytes conflict. Accepted inputs stay readable on later turns and replacement compute. | Same; E2B runs input files | PC-214 | `packages/server/src/sessions/session-inputs.test.ts` |
| Send work | `POST /v1/sessions/{sessionId}/requests`, `GET /v1/sessions/{sessionId}/requests/{requestId}`, `client.requests.submit`, `client.requests.get`, `pcd sessions submit`, `pcd sessions request` | Accepts durably before placement; one request runs per session; replays by request ID; expired dispatch deadlines fail unsent work. | Same; E2B placement unproven | PC-214 | `packages/server/src/sessions/managed-flow.test.ts` |
| Get fresh compute | `POST /v1/sessions/{sessionId}/resume`, `client.sessions.resume`, `pcd sessions resume` | Places new compute; earlier context comes from the history seed; released reservations are never reused. | Same; E2B gap: recovery on another worker (PC-204) | PC-214 | `packages/server/src/sessions/recovery-flow.test.ts` |
| Read the feed | `GET /v1/sessions/{sessionId}/conversation`, `client.sessions.conversation`, `client.sessions.snapshot`, `pcd sessions conversation` | Returns changes after a cursor; `reset: true` after a controller restart. | Same, store only | PC-214 | `packages/server/src/sessions/conversation-changes.test.ts` |
| Export history and follow events | `GET /v1/sessions/{sessionId}/history`, `GET /v1/sessions/{sessionId}/events`, `client.sessions.history`, `client.sessions.events`, `pcd sessions history`, `pcd sessions events` | Pages canonical records; streams durable state changes as SSE. A lost connection cancels nothing. | Same, store only | PC-214 | `packages/server/src/sessions/history-flow.test.ts`, `packages/sdk/src/resources/sessions/events.test.ts` |
| Cancel work | `POST /v1/sessions/{sessionId}/requests/{requestId}/cancel`, `POST /v1/sessions/{sessionId}/cancel`, `client.requests.cancel`, `client.sessions.cancel`, `pcd sessions cancel` | Stops one request or every request in the chat; siblings on shared compute keep running; retries return the same receipt. | Same; E2B runs cancel (Pi gets 3 s, then its process is retired) | PC-214 | `packages/server/src/sessions/stop-flow.test.ts`, `packages/server/src/sessions/session-stop-routes.test.ts` |
| Close a chat | `POST /v1/sessions/{sessionId}/close`, `client.sessions.close`, `pcd sessions close` | Refuses new work, waits for terminal requests, removes credentials and releases compute. | Same; E2B unproven | PC-214 | `packages/server/src/sessions/placement-close.test.ts` |
| Download results | `GET /v1/sessions/{sessionId}/requests/{requestId}/collection`, `GET /v1/sessions/{sessionId}/exports`, `GET /v1/sessions/{sessionId}/exports/{exportId}/content`, `client.requests.collection`, `client.files.exports`, `client.files.content`, `pcd sessions collection`, `pcd sessions exports`, `pcd sessions download` | Receipts and bytes stay readable after close, replacement and purge; reading never starts compute. | Same; E2B file publication unproven | PC-214 | `packages/server/src/sessions/generated-files.test.ts`, `packages/server/src/sessions/files-routes.test.ts` |
| Open a session preview | `POST /v1/sessions/{sessionId}/previews/{name}`, `client.sessions.openPreview`, `pcd sessions preview` | Returns a one-time URL for the session's current compute. | Same; E2B unproven | PC-210 | `packages/server/src/sessions/sdk-flow.test.ts` |
| Reference consumer | `examples/clients/managed-runtime` with the seven calls in [Connect a consumer](managed-consumers.md) | Runs a chat with only the public SDK and a sessions-only key. | Same; E2B unproven | PC-214 | `packages/server/src/sessions/reference-consumer.test.ts`, `bun --no-env-file examples/e2e/kubernetes-managed-sessions.ts` |

### Workspaces and agent turns

Consumer: SDK and CLI users and automation working with workspaces directly.
Owner: PC-217, except previews (PC-210), finite results (PC-209) and checkpoints.

| Operation | Old entry point | Expected outcome | Candidate | Owner | Named test |
|---|---|---|---|---|---|
| Create and wait | `POST /v1/workspaces`, `GET /v1/workspaces`, `GET /v1/workspaces/{id}`, `GET /v1/workspaces/{id}/changes`, `client.workspaces.create`, `client.workspaces.list`, `client.workspaces.all`, `client.workspaces.get`, `client.workspaces.change`, `client.workspaces.waitForReady`, `pcd workspaces create`, `pcd workspaces list`, `pcd workspaces get` | Idempotent create; queued admission with feedback; long-poll until ready. | Same; E2B runs fresh service workspaces; gaps: warm pools, private images | PC-217 | `packages/server/src/workspaces/app-workspace-creation.test.ts` |
| Cancel | `POST /v1/workspaces/{id}/cancel`, `client.workspaces.cancel`, `pcd workspaces cancel` | Stops the runtime with stop proof; the state becomes terminal. | Same; E2B runs | PC-217 | `packages/server/src/workspaces/cancel-race.test.ts` |
| Extend the deadline | `POST /v1/workspaces/{id}/lifetime` | Extends within deployment limits; credentials keep the workspace deadline. | Same, store only | PC-217 | `packages/server/src/workspaces/lifetime-creation.test.ts` |
| Clone a private repository | `pcd secrets put` with a setup issuer, then `pcd workspaces create` with `--source` ([private source](private-source.md)) | Setup clones with a short-lived lease that is revoked before the agent starts. | Same; E2B gap: source checkout | PC-217 (leases: PC-205) | `packages/server/src/testing/private-source.conformance.test.ts`, `bun run test:source:live` |
| Chat with a workspace agent | `POST /v1/workspaces/{id}/conversation/requests`, `GET /v1/workspaces/{id}/conversation`, `GET /v1/workspaces/{id}/conversation/live`, `GET /v1/workspaces/{id}/conversation/open`, `GET /v1/workspaces/{id}/conversations`, `GET /v1/workspaces/{id}/conversations/{conversation_id}`, `GET /v1/workspaces/{id}/conversations/{conversation_id}/live`, `client.conversations.list`, `client.conversations.acceptRequest`, `client.conversations.listConversations`, `client.conversations.read`, `client.conversations.live`, `client.conversations.open`, `pcd workspaces chat`, `pcd workspaces attach`, `pcd workspaces conversations` | Turns are stored as conversation documents and streamed live; history stays readable after the workspace ends. | Same; E2B runs chat | PC-217 | `packages/server/src/conversations/conversation-documents.test.ts`, `packages/server/src/conversations/conversation-requests.test.ts` |
| Send structured requests | `GET /v1/workspaces/{id}/requests`, `POST /v1/workspaces/{id}/requests`, `GET /v1/workspaces/{id}/requests/{requestId}`, `GET /v1/workspaces/{id}/requests/capabilities`, `client.workspaceRequests.submit`, `client.workspaceRequests.get`, `client.workspaceRequests.list`, `client.workspaceRequests.cancel` | Correlated request and response through the agent; capabilities list what the agent accepts. | Same; E2B unproven | PC-217 | `packages/server/src/conversations/agent-requests.test.ts` |
| Run executions | `GET /v1/workspaces/{id}/execution-runtime`, `POST /v1/workspaces/{id}/executions`, `GET /v1/workspaces/{id}/executions/{requestId}`, `POST /v1/workspaces/{id}/executions/{requestId}/cancel` | Durable execution with one outcome per request ID; cancel is targeted. | Same; E2B gap: finite-process templates (PC-209) | PC-217 | `packages/server/src/conversations/execution-routes.test.ts` |
| Read finite results | `GET /v1/workspaces/{id}/executions/{requestId}/exports`, `GET /v1/workspaces/{id}/exports/{objectId}/content` ([finite exports](finite-exports.md)) | One sealed manifest per execution; bytes readable after compute removal until expiry. | Same; E2B gap: finite-process templates | PC-209 | `packages/server/src/persistence/finite-exports.test.ts`, `packages/server/src/persistence/export-routes.test.ts` |
| Open a terminal | `GET /v1/workspaces/{id}/terminal`, `GET /v1/workspaces/{id}/terminal-sessions`, `client.terminals.connect`, `client.terminals.list`, `pcd workspaces terminal`, `pcd workspaces terminal-sessions` | Interactive terminal through the supervisor; reattach works; sessions are audited. | Same; E2B unproven | PC-217 | `packages/server/src/terminals/app-terminal.test.ts` |
| View the desktop and take screenshots | `POST /v1/workspaces/{id}/display`, `POST /v1/workspaces/{id}/display/screenshot`, `GET /v1/workspaces/{id}/outputs/{outputId}/content`, `client.displays.open`, `client.displays.capture`, `client.outputs.download`, `pcd workspaces display` | One-time view URL; screenshot stored as an audited output. | Same; E2B unproven for the alpha `desktop` and `browser` templates | PC-217 | `packages/server/src/displays/displays.test.ts`, `packages/server/src/displays/screenshots.test.ts` |
| Open a workspace preview | `GET /v1/workspaces/{id}/previews`, `POST /v1/workspaces/{id}/previews/{name}`, `client.previews.list`, `client.previews.open`, `pcd workspaces preview`, `pcd workspaces forward` | One-time URL or loopback forward to a declared preview; access ends with the workspace. | Same; E2B unproven | PC-210 | `packages/server/src/previews/preview-flow.test.ts`, `packages/cli/src/commands/workspaces/forward-server.test.ts` |
| Call a workspace service | `GET /v1/workspaces/{id}/services/{service}/*`, `POST /v1/workspaces/{id}/services/{service}/*`, `PUT /v1/workspaces/{id}/services/{service}/*`, `PATCH /v1/workspaces/{id}/services/{service}/*`, `DELETE /v1/workspaces/{id}/services/{service}/*` | Relays HTTP to a declared service; platform credentials never reach it. | Same; E2B unproven | PC-217 | `packages/server/src/relay/app-relay.test.ts` |
| Upload an attachment | `PUT /v1/workspaces/{id}/attachments/{attachmentId}`, `client.attachments.upload` | Stores an immutable attachment for the workspace. | Same; E2B runs input files | PC-217 | `packages/server/src/attachments/attachments.test.ts` |
| Read diagnostics | `GET /v1/workspaces/{id}/logs`, `GET /v1/workspaces/{id}/network-events`, `GET /v1/workspaces/{id}/outputs`, `client.logs.list`, `client.networkEvents.list`, `client.outputs.list`, `pcd workspaces logs`, `pcd workspaces network-events`, `pcd workspaces outputs` | Cursor pages of logs, egress decisions and outputs. | Same; E2B sends egress events | PC-217 | `packages/server/src/app.test.ts` |
| Read an artifact | `GET /v1/workspaces/{id}/artifacts/{name}` | Returns a declared artifact from the running workspace. | Same; E2B unproven | PC-217 | `packages/server/src/persistence/artifact-routes.test.ts` |
| Check a deployment | `pcd doctor` | Creates, probes and cancels a diagnostic workspace; `doctor: ok` after a correlated turn. | Same; PR #187 documents `pcd doctor --template rivet-pi` | PC-217 | `examples/e2e/doctor-check.test.ts` |

### Checkpoints and restore

Consumer: SDK and CLI users with persistence-enabled templates. The ticket split
gives no default owner; these rows name the E2B tickets that add the capability.

| Operation | Old entry point | Expected outcome | Candidate | Owner | Named test |
|---|---|---|---|---|---|
| Save a checkpoint | `POST /v1/workspaces/{id}/preserve`, `GET /v1/workspaces/{id}/checkpoints`, `GET /v1/checkpoints/{id}`, `POST /v1/checkpoints/{id}/verify`, `GET /v1/operations/{id}`, `client.workspaces.preserve`, `client.checkpoints.list`, `client.checkpoints.get`, `client.checkpoints.verify`, `client.operations.get`, `pcd workspaces preserve`, `pcd checkpoints list`, `pcd checkpoints get`, `pcd checkpoints verify` | Stops the workspace and returns a durable operation and a verified checkpoint. | Same; E2B gap: checkpoints | PC-203 | `packages/server/src/persistence/persistence.test.ts` |
| Restore or resume | `POST /v1/checkpoints/{id}/restore`, `POST /v1/workspaces/{id}/recreate`, `POST /v1/workspaces/{id}/resume`, `client.checkpoints.restore`, `client.workspaces.recreate`, `client.workspaces.resume`, `pcd workspaces restore`, `pcd workspaces recreate`, `pcd workspaces resume` | Starts a new workspace from a checkpoint; resume also continues the conversation. | Same; E2B gap: checkpoints and recovery on another worker | PC-204 | `packages/server/src/persistence/restore-target.test.ts` |

### Cleanup

Consumer: SDK and CLI users and operators. Owner: PC-206.

| Operation | Old entry point | Expected outcome | Candidate | Owner | Named test |
|---|---|---|---|---|---|
| Purge a workspace | `POST /v1/workspaces/{id}/purge`, `client.workspaces.purge`, `pcd workspaces purge` | Removes owned content and returns a durable operation with deletion evidence. | Same; E2B must also remove the VM and its files | PC-206 | `packages/server/src/persistence/persistence-purge.test.ts` |
| Purge for a principal | `POST /v1/principals/{principalId}/workspaces/{id}/purge`, `GET /v1/principals/{principalId}/operations/{id}`, `client.recovery.purge`, `client.recovery.operation` | An administrator purges a principal's workspace and reads the operation. | Same | PC-206 | None found; add one |
| Delete conversations and exports | `DELETE /v1/workspaces/{id}/conversation`, `DELETE /v1/workspaces/{id}/conversations/{conversation_id}`, `client.conversations.delete`, `DELETE /v1/workspaces/{id}/exports/{exportId}` | Deletes the record and its bytes and releases retained capacity. | Same, store only | PC-206 | `packages/server/src/conversations/conversation-retention.test.ts`, `packages/server/src/persistence/export-routes.test.ts` |
| Delete checkpoints and prune storage | `DELETE /v1/checkpoints/{id}`, `client.checkpoints.delete`, `pcd checkpoints delete`, `POST /v1/storage/prune`, `client.administration.pruneStorage`, `pcd storage prune`, `pcd storage list-orphans` | Deletes content and metadata asynchronously; prunes expired checkpoints; lists orphans. | Same; nothing to prune until E2B has checkpoints | PC-206 | `packages/server/src/persistence/persistence-cleanup.test.ts` |
| Purge a whole account | `GET /v1/account/purge`, `POST /v1/account/purge`, `GET /v1/account/purge/keys/{id}` (admin socket) | Fences the account, erases its data and reports progress per key. | Same; E2B must include VMs | PC-206 | `packages/server/src/maintenance/account-purge.test.ts` |

### Templates

Consumer: operators who publish templates, and Lab users. Owner: PC-201.

| Operation | Old entry point | Expected outcome | Candidate | Owner | Named test |
|---|---|---|---|---|---|
| Validate and render offline | `pcd templates validate`, `pcd templates render` | Checks manifests and renders one immutable, deployable template. | Same; PC-201 adds pinned Git recipes and E2B builds | PC-201 | `packages/cli/src/commands/templates/workload.test.ts` |
| Publish, list and retire | `POST /v1/templates`, `GET /v1/templates`, `GET /v1/templates/{name}`, `DELETE /v1/templates/{name}/{version}`, `client.templates.page`, `client.templates.list`, `client.templates.publish`, `client.templates.retire`, `pcd templates import`, `pcd templates list` | Publishes immutable versions; profiles follow the active release; retire stops new use. | Same, store only; E2B also needs one VM build per rendered template | PC-201 | `packages/server/src/templates/template-mutations.test.ts` |

| Shipped template | Name and format | Candidate | Owner |
|---|---|---|---|
| `examples/templates/fixture-echo.json` | `fixture-echo`, v1 service | E2B unproven | PC-201 |
| `examples/templates/pi-harness.json` | `pi-harness`, v1 service | E2B unproven; PR #187 ships `rivet-pi` instead | PC-201 |
| `examples/templates/pi-managed.json` | `pi-managed`, v1 managed-session producer | E2B unproven | PC-201 |
| `examples/templates/persistent-echo.json` | `persistent-echo`, v1 with persistence | E2B gap: checkpoints | PC-201 |
| `examples/workloads/finite-process.json` | `workload-fixture`, v1 finite process | E2B gap: finite-process templates | PC-201 (runner: PC-209) |
| `examples/templates/controller-probe.json` | `echo-harness`, alpha | E2B unproven for alpha templates | PC-201 |
| `examples/templates/desktop.json` | `desktop`, alpha with display | E2B unproven for alpha templates | PC-201 |
| `examples/templates/browser.json` | `browser`, alpha with display | E2B unproven for alpha templates | PC-201 |

### Access and credentials

Consumer: operators and consumer backends. Owner: PC-205.

| Operation | Old entry point | Expected outcome | Candidate | Owner | Named test |
|---|---|---|---|---|---|
| Manage principals | `GET /v1/principals`, `POST /v1/principals`, `GET /v1/principals/{principalId}`, `PATCH /v1/principals/{principalId}`, `client.principals.list`, `client.principals.get`, `client.principals.create`, `client.principals.update`, `pcd principals create`, `pcd principals get`, `pcd principals list`, `pcd principals update` | Creates and updates principals with scopes and template grants. | Same, store only | PC-205 | `packages/server/src/administration/principals-routes.test.ts` |
| Apply the principals file | `GET /v1/principals/plan`, `POST /v1/principals/reconcile` (admin socket), `pcd principals plan`, `pcd principals reconcile`, `pcd principals admission-map` | Shows and applies file changes without a restart; key files are written outside workspaces. | Same, store only | PC-205 | `packages/server/src/administration/principal-plan-admin.test.ts` |
| Issue, rotate and revoke keys | `GET /v1/principals/{principalId}/keys`, `POST /v1/principals/{principalId}/keys`, `DELETE /v1/principals/{principalId}/keys`, `DELETE /v1/principals/{principalId}/keys/{keyId}`, `POST /v1/principals/{principalId}/keys/{keyId}/rotate`, `GET /v1/keys/expiring`, `GET /v1/keys/metrics`, `client.keys.list`, `client.keys.all`, `client.keys.expiring`, `client.keys.issue`, `client.keys.rotate`, `client.keys.revoke`, `client.keys.revokeAll`, `pcd keys issue`, `pcd keys list`, `pcd keys rotate`, `pcd keys revoke`, `pcd keys revoke-all`, `pcd keys expiring` | Finite keys with explicit scopes; revocation is immediate. | Same, store only | PC-205 | `packages/server/src/administration/keys.test.ts`, `packages/server/src/administration/key-rotation-routes.test.ts`, `packages/server/src/administration/key-expiry-routes.test.ts` |
| Create an owner key | `POST /v1/owner` (admin socket), `pcd superuser create` | Shows a finite owner key once. | Same, store only | PC-205 | `packages/server/src/lifecycle/local-controller.test.ts` |
| Store controller secrets | `PUT /v1/secrets/{name}`, `GET /v1/secrets`, `DELETE /v1/secrets/{name}`, `client.secrets.put`, `client.secrets.list`, `client.secrets.retire`, `pcd secrets put`, `pcd secrets list`, `pcd secrets retire` | Encrypted registry and issuer settings; responses hold metadata only. | Same; E2B gap: private image pulls | PC-205 | `packages/server/src/secrets/secret-routes.test.ts` |
| Renew runtime credentials | Issuer in the principals file ([runtime credentials](runtime-credentials.md)) | Workspaces get only scoped, expiring credentials; revoke on close. | Same; E2B delivers the usual expiring secret | PC-205 | `packages/server/src/testing/runtime-credential.conformance.test.ts` |

### Operating a controller

Consumer: operators. Owner: PC-217, except backup, restore and migration (PC-215).

| Operation | Old entry point | Expected outcome | Candidate | Owner | Named test |
|---|---|---|---|---|---|
| Run and probe the controller | `pcd serve`, `pcd server start`, `pcd server status`, `pcd server stop`, `GET /livez`, `GET /readyz` | Starts with a private data folder; readiness names failing checks. | Same with `POCKETCODER_DRIVER=e2b` | PC-217 | `packages/cli/src/commands/server/process.test.ts`, `packages/server/src/observability/controller-health.test.ts` |
| Inspect warm capacity | `GET /v1/warm-pools`, `client.administration.warmPools`, `pcd pools list`, `GET /v1/usage/warm-claims` (admin socket) | Lists warm pools, their metrics and claims. | Same; E2B gap: warm pools | PC-217 | `packages/server/src/administration/usage-runtime.test.ts` (pool listing: none found) |
| Inspect checkpoint storage | `GET /v1/storage/inventory`, `client.administration.storageInventory`, `pcd storage doctor` | Checks the storage backend and its inventory. | Same; E2B gap: checkpoints | PC-217 | None found; add one |
| Report release and health to the manager | `GET /v1/release`, `GET /v1/monitoring` (admin socket) | Returns the controller release and health sample. | Same | PC-217 | `bun run example:e2e:managed-monitoring` |
| Suspend and resume an account | `GET /v1/account`, `POST /v1/account/verify`, `POST /v1/account/suspend`, `POST /v1/account/resume` (admin socket) | Fences new work and resumes it; verify proves state. | Same; E2B must stop VMs on suspend | PC-217 | `packages/server/src/maintenance/account-suspend.test.ts` |
| Back up and restore | `POST /v1/backup` (admin socket), `pcd backup create`, `pcd backup verify`, `pcd backup restore` | Writes and checks a private archive; restore starts in recovery. | Same, store only | PC-215 | `packages/server/src/backup/controller-backup.test.ts`, `packages/cli/src/commands/backup.test.ts` |
| Off-node backup and restore | `POST /v1/backup/off-node`, `POST /v1/backup/runtime-proof`, `GET /v1/backup/restoration` (admin socket), `pcd backup create-off-node`, `pcd backup restore-off-node` | Encrypted backup in object storage; restore after the source is fenced. | Same; E2B runtime proof unproven | PC-215 | `packages/server/src/backup/off-node-backup.test.ts` |
| Finish recovery | `GET /v1/recovery`, `POST /v1/recovery/claim`, `POST /v1/recovery/runtime`, `POST /v1/recovery/complete` (admin socket in recovery), `pcd recovery status`, `pcd recovery complete` | Replays the deletion journal, fences old runtimes and grants, then serves. | Same; E2B must fence old VMs | PC-215 | `packages/server/src/recovery/complete-recovery.test.ts`, `packages/server/src/recovery/off-node-runtime.conformance.test.ts` |
| Migrate the database | `pcd db migrate`, `pcd db status` | Applies pending migrations under a lock; restartable conversion. | Same | PC-215 | `packages/cli/src/commands/db/index.test.ts`, `scripts/upgrade/upgrade.test.ts` |

### Hosted manager

Consumer: the hosted-service operator. The manager runs one controller per
account on Kubernetes. Owner per row.

| Operation | Old entry point | Expected outcome | Candidate | Owner | Named test |
|---|---|---|---|---|---|
| Manage accounts | `POST /v1/accounts`, `GET /v1/accounts`, `GET /v1/accounts/{id}`, `POST /v1/accounts/{id}/suspend`, `POST /v1/accounts/{id}/resume`, `POST /v1/accounts/{id}/owner`, `GET /v1/accounts/{id}/usage`, `GET /v1/operations/{id}` | Creates accounts with their own API and view hosts; lifecycle returns operations. | Same manager; account controllers would use the e2b driver | PC-217 (deployment: PC-207) | `packages/manager/src/http/app.test.ts`, `packages/manager/src/http/lifecycle.test.ts` |
| Back up and restore accounts | `POST /v1/accounts/{id}/backups`, `GET /v1/accounts/{id}/backups`, `POST /v1/accounts/{id}/restore` | Scheduled and on-demand encrypted backups; restore onto fresh storage. | Same | PC-215 | `packages/manager/src/http/backup.test.ts` |
| Upgrade accounts | `GET /v1/releases`, `POST /v1/accounts/{id}/upgrade`, `POST /v1/accounts/{id}/upgrade-recovery` | Moves an account to a listed release and recovers a failed upgrade. | Same | PC-215 | `packages/manager/src/http/upgrade.test.ts` |
| Purge an account | `POST /v1/accounts/{id}/purge` | Erases the account, its storage and DNS, with progress and rollback rules. | Same; E2B must include VMs | PC-206 | `packages/manager/src/purge/completion.test.ts` |
| Scrape health metrics | `GET /metrics` | Prometheus metrics for alerts ([monitoring](monitoring.md)). | Same; E2B adds no node metrics yet | PC-217 | `packages/manager/src/http/metrics.test.ts` |

### Workspace agent channel

Consumer: the supervisor inside each workspace. These routes are internal; they
are listed because the e2b driver must keep them reachable.

| Operation | Old entry point | Expected outcome | Candidate | Owner | Named test |
|---|---|---|---|---|---|
| Connect and report egress | `GET /v1/agent/connect`, `POST /v1/internal/egress/events` | The supervisor registers with an expiring secret; egress decisions are stored. | Same; E2B runs (PR #187) | PC-217 | `packages/server/src/app.test.ts` |
| Join a warm pool | `GET /v1/agent/pool-connect` | A warm runtime waits for a claim. | E2B gap: warm pools | PC-217 | `packages/runtime-core/src/warm-pool/warm-pool-fixtures.test.ts` |
| Upload a screenshot | `PUT /v1/agent/screenshots/{id}` | Stores the captured image for its request. | Same; E2B unproven | PC-217 | `packages/supervisor/src/displays/screenshots.test.ts` |
| Transfer a checkpoint archive | `PUT /v1/agent/checkpoints/{operationId}/archive`, `GET /v1/agent/checkpoints/{operationId}/archive` | Streams checkpoint content to and from the controller. | E2B gap: checkpoints | PC-203 | `packages/supervisor/src/agent/supervisor-transfers.test.ts` |

### Prompt Studio extensions

Consumer: Lab and Sessions users in Prompt Studio. Owner: PC-208.

| Operation | Old entry point | Expected outcome | Candidate | Owner | Named test |
|---|---|---|---|---|---|
| Browse and open the Lab | `pocketcoder:lab.read`, `pocketcoder:lab.select`, `pocketcoder:lab.open`, `pocketcoder:refresh` | Shows instances, templates and machines from the configured controller. | Same commands on an e2b controller | PC-208 | `.pstdio/extensions/pocketcoder/src/lab-commands.test.ts`, `.pstdio/extensions/pocketcoder/src/workbench.test.ts` |
| Manage templates | `pocketcoder:templates.save`, `pocketcoder:templates.delete`, `pocketcoder:templates.catalog`, `pocketcoder:templates.choices`, `pocketcoder:templates.import`, `pocketcoder:templates.publish`, `pocketcoder:templates.selected-choices`, `pocketcoder:templates.import-selected`, `pocketcoder:templates.publish-selected`, `pocketcoder:templates.retire-selected`, `pocketcoder:templates.retire-row`, `pocketcoder:templates.view-published-row`, `pocketcoder:templates.delete-row`, `pocketcoder:templates.view-row`, `pocketcoder:templates.open-catalog` | Edits local templates and publishes or retires them through the API. | Same | PC-208 | `.pstdio/extensions/pocketcoder/src/template-commands.test.ts`, `.pstdio/extensions/pocketcoder/src/template-import.test.ts` |
| Run local instances | `pocketcoder:instances.choices`, `pocketcoder:instances.launch`, `pocketcoder:instances.start`, `pocketcoder:instances.stop`, `pocketcoder:instances.remove`, `pocketcoder:instances.start-selected`, `pocketcoder:instances.stop-selected`, `pocketcoder:instances.remove-selected` | Starts and stops local PocketCoder controllers. | Same; an instance could select the e2b driver | PC-208 | `.pstdio/extensions/pocketcoder/src/instance-commands.test.ts`, `.pstdio/extensions/pocketcoder/src/instance-removal.test.ts` |
| Launch and use machines | `pocketcoder:machines.launch`, `pocketcoder:machines.connect`, `pocketcoder:machines.delete`, `pocketcoder:machines.launch-selected`, `pocketcoder:machines.connect-row`, `pocketcoder:machines.delete-row`, `pocketcoder:machines.delete-selected`, `pocketcoder:machines.relaunch`, `pocketcoder:machines.resume`, `pocketcoder:machines.relaunch-row`, `pocketcoder:machines.resume-row`, `pocketcoder:machines.watch`, `pocketcoder:sessions.open` | Launches a workspace, opens it in Sessions, and relaunches or resumes it. | Same; resume needs checkpoints (PC-204) | PC-208 | `.pstdio/extensions/pocketcoder/src/machines.test.ts`, `.pstdio/extensions/pocketcoder/src/machine-lifecycle.conformance.test.ts`, `.pstdio/extensions/pocketcoder/src/managed-sessions.conformance.test.ts` |
| Use a controller as a workspace provider | `pocketcoder-workspaces:launch`, `pocketcoder-workspaces:connect`, `pocketcoder-workspaces:delete`, `pocketcoder-workspaces:refresh` | Creates, connects and deletes remote workspaces from Prompt Studio. | Same | PC-208 | `.pstdio/extensions/pocketcoder-workspaces/src/controller-flow.conformance.test.ts` |

PC-209 owns running a consumer's CI job inside a VM. PC-210 owns temporary
previews. Both reuse the routes above.

### Release and CI

Consumer: maintainers. Owner: PC-216. Each job keeps its current trigger and
timeout. The named test is the job itself.

| Workflow | Old jobs | Expected outcome | Candidate |
|---|---|---|---|
| `ci.yml` | `ci.yml:plan`, `ci.yml:quality`, `ci.yml:types`, `ci.yml:units`, `ci.yml:stores`, `ci.yml:smoke`, `ci.yml:full`, `ci.yml:build`, `ci.yml:checks` | Affected checks on PRs; the required `CI` gate. | Keep; add e2b driver tests |
| `ci-full.yml` | `ci-full.yml:integration`, `ci-full.yml:contracts`, `ci-full.yml:performance`, `ci-full.yml:service-fixtures`, `ci-full.yml:harness-fixtures`, `ci-full.yml:packages`, `ci-full.yml:platform`, `ci-full.yml:installation`, `ci-full.yml:services`, `ci-full.yml:monitoring`, `ci-full.yml:images`, `ci-full.yml:harnesses`, `ci-full.yml:kubernetes-shared-storage`, `ci-full.yml:kubernetes-service-inputs`, `ci-full.yml:kubernetes-helm`, `ci-full.yml:extensions`, `ci-full.yml:checks` | Full merge-queue qualification. | Keep; add an uncached live E2B job |
| `ci-packages.yml` | `ci-packages.yml:packages` | Builds and packs the CLI and SDK once. | Keep |
| `ci-platform.yml` | `ci-platform.yml:embedded-database`, `ci-platform.yml:native`, `ci-platform.yml:checks` | PGlite and native binary qualification. | Keep |
| `ci-services.yml` | `ci-services.yml:managed-accounts`, `ci-services.yml:managed-accounts-cilium`, `ci-services.yml:kind-private-registry`, `ci-services.yml:manager-recovery`, `ci-services.yml:managed-upgrade`, `ci-services.yml:checks` | Hosted-service qualification on kind. | Keep while the Kubernetes driver ships |
| `ci-images.yml` | `ci-images.yml:validate` | Builds, scans and smoke-tests candidate images. | Keep; add the E2B VM recipe |
| `candidate-installation.yml` | `candidate-installation.yml:install` | Installs the packed candidate on macOS. | Keep |
| `managed-monitoring.yml` | `managed-monitoring.yml:managed-monitoring` | Alerts fire and resolve. | Keep |
| `native-startup-diagnostic.yml`, `native-normal-startup-diagnostic.yml` | `native-startup-diagnostic.yml:compile`, `native-startup-diagnostic.yml:first-start`, `native-normal-startup-diagnostic.yml:first-start` | Native first-start timing evidence. | Keep |
| `images.yml` | `images.yml:test`, `images.yml:diagnostics`, `images.yml:normal-startup-diagnostics`, `images.yml:publish`, `images.yml:operator-release` | Publishes scanned candidate images and the operator bundle. | Keep; add E2B template build inputs |
| `release-images.yml` | `release-images.yml:release` | Points release tags at candidate digests without rebuilding. | Keep |
| `release-packages.yml` | `release-packages.yml:release` | Versions or publishes the CLI and SDK. | Keep |
| `chart.yml` | `chart.yml:publish` | Lints and publishes the Helm chart. | Keep (deployment: PC-207) |
| `pilot-images.yml` | `pilot-images.yml:images` | Publishes synthetic pilot images. | Keep |
| `check-license.yml`, `pr-labels.yml`, `ci-timing.yml` | `check-license.yml:licenses`, `pr-labels.yml:label`, `ci-timing.yml:report` | License check, PR area labels and feedback timing. | Keep |

Root test commands in `test:all`: `test:performance`, `test:browser`,
`test:unit`, `test:integration`, `test:deploy`, `example:test`,
`check-licenses:test`, `check-boundaries:test`, `check-migrations:test`,
`pack:check:test`, `images:check:test`, `test:extensions` and `ci:test`
(`inventory:test` is added with this inventory). Full CI runs each of them; PC-216
keeps that rule. The separate live and end-to-end commands (`test:postgres`,
`test:source:live`, `test:runtime:live`, `test:kind:registry` and the
`example:e2e:*` scripts) also map to a candidate check or an approved retirement.
Deployment targets (`deploy/compose`, `deploy/helm`, `deploy/kubernetes`,
`deploy/digitalocean`, `deploy/monitoring`, `deploy/recovery`, `deploy/image`)
belong to PC-207 for installation and PC-216 for qualification.

### Fresh deployment

The E2B and Rivet deployment starts with empty data stores. Create fresh
principals, credentials, templates, workspaces, and sessions on the candidate.
Records, credentials, active workspaces, and saved checkpoints stay in the
legacy deployment. This cutover does not transfer or delete them. The legacy
retirement owner and date still need approval.

The inventory still includes recovery, restore, export, and purge. Qualify those
operations with records created on the candidate. Keep the existing product
upgrade and rollback tests for the releases and drivers they cover.

### Open items before cutover

- **Owners outside the default split.** Checkpoints use PC-203 and restore uses
  PC-204. Warm pools are assigned to PC-217 but may belong to PC-221. Hosted
  manager accounts are assigned to PC-217 with PC-207 for deployment. Confirm
  these owners before closing PC-213.
- **Rows without a named test.** Purge for a principal (`client.recovery.purge`),
  warm-pool listing, and storage inventory have no direct test. PC-211 needs one
  before it can check those rows.
- **Released consumer run.** The released reference consumer has not yet been run
  on disposable infrastructure to record its outcomes. `reference-consumer.test.ts`
  covers the same calls in CI.

## A consumer CLI from an image harness to a Rivet recipe

A consumer that baked its CLI into a workspace image, with a harness that fetched
the CLI's token, can move that chat to a lightweight Rivet workspace. Nothing in
the managed API changes for its app: the same sessions, requests, cancel and
history. What moves:

| Image harness | Rivet recipe |
| --- | --- |
| The CLI is installed in the image | The CLI is an agentOS package in `spec.packages`, pinned by version and digest |
| The harness gets the CLI's token at start and refreshes it | The CLI's token is a credential slot; the controller and worker renew, rotate and revoke it |
| The image's network rules | The template's `network`, without `allowPrivate` |
| One image digest per revision | One template version per revision, one profile per revision |

Steps:

1. Build the CLI as a bundled CommonJS Node program and assemble its package.
   See [build inputs](templates.md#build-inputs).
2. Turn the token service into the profile's issuer. It mints the CLI slot's
   short-lived tokens itself and forwards the model slot to the model gateway's
   issuer. Set `revoke: true`. See [the CLI's token](templates.md#the-clis-token).
3. Write the template: the Rivet worker's pins, Pi, the model slot, the CLI slot
   and the package, with `env` that points the CLI at its API and at
   `credentialSlot:<slot>`. Allow the API's domain in `network`.
4. Add a profile for new chats on the fresh deployment. Old chats stay on the
   legacy deployment pending approved retirement.

Rivet workspaces have no attachments, previews or source checkout yet. A chat
that needs them stays on the image.

Rivet sandboxes now follow the template's `network`. Before, they had no network
at all. A template without `network` is unrestricted, so its agent's tools can
now reach public addresses. Set `{ "mode": "restricted", "allow": [] }` to keep
a Rivet template without network.
