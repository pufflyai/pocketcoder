# Managed sessions

A consumer declares profiles and issuers in the controller's principals file. Its
backend uses a key with `sessions:read` and `sessions:write`. It keeps session and
request IDs. PocketCoder owns placement, limits, credentials, replay and history.
See [consumer setup](managed-consumers.md) for a complete example.

## Profiles

`GET /v1/session-profiles/{name}` returns the caller's profile, its next template
version, limits and disabled state. Profiles have no write API. The controller
re-reads the principals file at startup and every five minutes. Use
`pcd principals plan` to preview changes, or `pcd principals reconcile` to apply
that same mounted file now. Neither operation restarts the controller.

A profile names a template and may pin `templateVersion`. Without a pin, each
placement uses the template's active version. Pinning an earlier version rolls
back future placements. Removing a profile disables new sessions; existing
sessions continue with its last settings.

Defaults are one workspace per owner, one session per workspace, exclusive
placement, and a 600-second dispatch deadline. A profile may name an issuer in
the same principal's `issuers` map. Managed issuers need no vault key.

## Sessions and placement

Create with `{sessionId, profile, owner, group?}`. The group defaults to the owner.
Creating the same identity again returns the original session. Changing its
profile, owner or group conflicts. List with `GET /v1/sessions?owner=&state=open`.
All access stays within the authenticated principal.

`workspacesPerOwner` counts across groups and template versions for one
`(principal, profile, owner)`. Shared placement joins the fullest compatible
workspace within `sessionsPerWorkspace`. Sharing requires the same principal,
profile, owner, group and template release, plus an installed producer that
reports parallel conversations, deduplicated accept, lookup and targeted cancel.

A durable reservation precedes workspace creation. Other sessions wait while a
compatible workspace launches, then join after its capabilities are known. A
restart continues the recorded placement with the same workspace ID.

When the owner has reached the workspace limit and a compatible shared workspace
is full, a waiting chat can take one idle chat's slot. The message adapter must
advertise both `history-seed` and `process-per-turn`. The latter guarantees the
agent process exits before the adapter reports a terminal result. Rebuild the
Pi image after updating the controller to enable this. Older images and adapters
that retain processes between turns keep the workspace drain behavior.

PocketCoder chooses the chat with the oldest activity after its requests and
cleanup finish. It becomes `suspended` with reason `yielding_slot` while
PocketCoder revokes its credentials. The slot stays reserved until the
credentials are removed or expire. If the issuer is unavailable, the controller
keeps retrying revocation even after expiry lets the chat release its slot.
After 30 seconds without confirmation,
placement can try another idle slot or drain idle compute. Other chats keep
running. Once the slot is released, the reason clears and the chat stays
suspended until it resumes with its history. Cancel still ends the current
requests and leaves the chat open.

If a shared slot cannot serve the request, PocketCoder can drain an idle workspace: other template
releases first, then other groups, then least recent use. Draining blocks joins
and new turns. Running turns prevent a drain. Capacity is released only after
cleanup evidence for that workspace generation. Its sessions become suspended
and place again when they have work. A new message also moves an older live
binding to the profile's current template release once its work has finished.

A profile's optional `idleSeconds` sets a warm period. When a workspace has had
no queued or unfinished request for that long, its sessions become `suspended`
with reason `workspace_idle`. On E2B, PocketCoder pauses the sandbox and frees
its active workspace slot. The next message waits for capacity and wakes the
same sandbox. The original workspace deadline still applies while it is paused.
Other providers drain idle workspaces. The next message places new compute and
starts the session from its last saved turn (see [session files](#session-files)).
Without `idleSeconds`, idle compute stays until its deadline or a drain for room.

The controller-wide and per-principal admission limits still apply. Managed
placements wait when the principal limit is full; they do not bypass admission.

## Memory and credentials

Every request to a producer that reports `history-seed` carries the session's
committed history: its completed turns, oldest first. The seed carries user
text, assistant final text and tool activity summaries. Raw tool output stays
behind. An agent that still holds the conversation in memory ignores the seed.
One that starts fresh uses it: on new compute, after a cancel ended its process,
or after its service restarted. The controller builds the seed when it sends the
request and does not store it.

Interrupted, canceled, failed and lost turns stay in the session history for
clients and operators, but they are never model context. The default limit is
1 MiB (`POCKETCODER_SESSION_SEED_BYTES`). The oldest messages are omitted when
needed. The first turn on new compute then reports `reasonCode:
context_trimmed`.

## Session files

A producer that reports `recovery-points` works in one directory per session
and saves it after each completed turn. Each request carries a one-use upload
grant for one recovery point. Upload and restore grants belong to the receiving
runtime and expire when it ends or after an hour, whichever comes first.
The controller checks every entry of the archive and keeps it in its data
folder. The point becomes the session's recovery point in the same transaction
that records the completed turn. A failed, canceled, interrupted or lost turn,
or a failed upload, keeps the previous point.

When a session moves to other compute, the request carries a one-use restore
grant. The producer verifies the archive before installing it into a missing
or older session directory. The agent then gets history through the restored
turn. If the producer can keep files from a later placement, it supplies the
full completed history. An interrupted restore leaves the previous directory
available. The controller keeps the two newest points of each session. It deletes
older points, points whose turn never completed once their grant expires, and
every point of a closed session.

### Recovery states

The session state and the conversation's `recoveryPoint` show where recovery
stands. `recoveryPoint` names the completed turn whose files new compute starts
from, or is `null` before the first saved turn.

| What happened | What clients see |
|---------------|------------------|
| No compute; the session waits for work | `suspended` |
| New compute is starting | `provisioning`; the next request restores `recoveryPoint` |
| The session can run requests | `ready` |
| New compute could not start | `failed` with `placement_failed`; `POST /v1/sessions/{sessionId}/resume` tries again |
| The files could not be restored | that request ends `failed` with `restore_failed`; the next request tries the restore again |

History and the recovery point stay readable in every state.

Each credential slot has a separate session lease and install acknowledgement.
A session dispatches credentialed work only while ready. Every delivery is a
fresh mint. Rotation reads the current issuer token file, so session age and
operator token changes do not end a chat. See [runtime credentials](runtime-credentials.md).

Shared compute is one trust zone: sibling sessions can read one another's files
and leases. Owner and group restrict placement; they do not isolate processes
inside a workspace. Model access and spend belong to the consumer's gateway.

## Upgrade

PC-186 replaces the managed API and recreates managed rows in one migration.
There is no compatibility layer for old managed profiles, scopes, policies or
credential bindings. Plain workspace APIs and their retained history are unchanged.
