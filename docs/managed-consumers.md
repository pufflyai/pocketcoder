# Connect a consumer

A consumer needs one principals-file entry, one issuer endpoint if its agent
needs business credentials, and seven API calls. Its backend keeps chat and
request IDs. PocketCoder owns profiles, limits, placement, credential delivery,
replay, cancel/close, memory and the conversation feed.

## Controller configuration

Mount this file only into the controller and set `POCKETCODER_PRINCIPALS_FILE`:

```json
{
  "principals": [{
    "name": "chat-backend",
    "scopes": ["sessions:read", "sessions:write"],
    "templates": ["chat-agent"],
    "key": { "target": { "kind": "file", "path": "/run/backend-key/token" } },
    "issuers": {
      "chat": {
        "url": "https://backend.example/internal/agent-issuer",
        "tokenFile": "/etc/pocketcoder/issuers/chat/token",
        "revoke": false
      }
    },
    "profiles": {
      "chat": {
        "template": "chat-agent",
        "issuer": "chat",
        "placement": "shared",
        "limits": { "workspacesPerOwner": 1, "sessionsPerWorkspace": 5 },
        "dispatchDeadlineSeconds": 600,
        "idleSeconds": 900
      }
    }
  }]
}
```

The backend reads the controller-written key file. Workspaces cannot mount it.
For Kubernetes, use a `kubernetes-secret` key target. Create the empty Secret in
the backend namespace first. Grant the controller service account `get` and
`patch` on that Secret name only; it needs no namespace-wide create permission.
Mount the issuer token separately in the controller's own namespace.

Publish `chat-agent` through the template API with operator authority. The
profile follows its active release. To roll back, add a `templateVersion` pin.
Use `pcd principals plan`, then `pcd principals reconcile` for an immediate file
update, or let the five-minute reconciliation pass apply it. A ConfigMap change
must not restart the controller merely to reload profiles.

## Stateless issuer

Check the controller bearer and authorize `session_id` against the consumer's
own chat record, user and group. Reply with a short-lived credential scoped to
that chat, user and business permissions, bounded by the requested expiry.
Return `403 {"refused":true}` when access is denied. The credential can include
`generation`, letting a gateway reject an old placement.

Do not store request IDs or credentials to reproduce old replies. PocketCoder
always mints fresh. Rotation changes the mounted token file; accept the old and
new controller bearer briefly during rollout. When immediate business cutoff is
needed, the resource rejects credentials for a closed chat. Alternatively, enable
session-wide generation revoke. See [the protocol](runtime-credentials.md).

## Seven calls

| Job | HTTP call | SDK |
| --- | --- | --- |
| Open a chat | `POST /v1/sessions` | `client.sessions.create({sessionId, profile: "chat", owner, group})` |
| List a user's chats | `GET /v1/sessions?owner=&state=open` | `client.sessions.list({owner, state: "open"})` |
| Attach a file | `PUT /v1/sessions/{id}/inputs/{inputId}` | `client.sessions.upload(id, file)` |
| Send | `POST /v1/sessions/{id}/requests` | `client.requests.submit(id, {requestId, message, attachments})` |
| Read changes | `GET /v1/sessions/{id}/conversation?after=` | `client.sessions.conversation(id, {after})` |
| Stop work | `POST /v1/sessions/{id}/cancel` | `client.sessions.cancel(id)` |
| Close | `POST /v1/sessions/{id}/close` | `client.sessions.close(id)` |

Uploaded files become session inputs when a request accepts their IDs. Later
turns in that same session can read those exact bytes without resending historical
attachment IDs. The controller reprojects accepted inputs after workspace
replacement. New uploads on later queued requests stay hidden until their own
sequence. Accepted files remain pinned while session history is retained and the
session is open; unaccepted staging still expires. See [managed input lifetime](input-storage.md#managed-session-files).

A profile health check uses `client.profiles.get("chat")`. The consumer authorizes
every call before passing its session ID to PocketCoder. Owners and groups are
opaque IDs from those authorized records, never unchecked browser values.

Create session and request IDs before sending. Retry a lost reply with the same
message and attachment IDs. A browser outbox may retain unsent messages; the
backend needs no provisioning mirror, request-body store, deadline, profile
revision, lease record or owner key.

Merge feed changes by message/request ID. Clear the view when `reset` is true.
A chat placed on fresh compute keeps its earlier context through the history
seed. The consumer does not copy agent files or wait for the first workspace.

## Runtime choice

The operator picks the runtime per controller: lightweight Rivet actors or
full-Linux E2B VMs. See [choose a runtime](templates.md#choose-a-runtime-rivet-or-e2b).
The seven calls are the same on both. A key with `templates:read` sees the
runtime in the catalog:

```ts
const [template] = await client.templates.list();
// { kind: "rivet", unsupportedOperations: ["attachments", "previews", "terminals", "displays"] }
console.log(template.provider);
```

A call that needs a missing operation, such as an upload to a Rivet session,
throws `PocketCoderError` with `status` 409, `code` `"operation.unsupported"` and
`details` `{ provider, operation }`. Do not retry it; hide the feature for that
profile instead. See [unsupported operations](api.md#unsupported-operations).

## Attribute agent work

The agent process sees `POCKETCODER_TURN_ID`. A tool can send it in a header such
as `X-Chat-Turn`. The consumer chooses the chat from the credential, then
checks that the feed lists this turn for that chat before displaying work under
it. If it does not, display the work at chat level. The turn ID is a display hint;
shared-workspace siblings can read one another's files and environment.

The [reference consumer](../examples/clients/managed-runtime/consumer.ts) uses
only the public SDK. Consumers adopt this contract in their own rollout;
PocketCoder does not change their business authorization or model spend controls.

Run `bun --no-env-file examples/e2e/kubernetes-managed-sessions.ts` to qualify the managed API on an owned Kind cluster. It runs five parallel chats on one workspace, drains idle compute for another group, and checks close cleanup. The fixture deletes its own cluster and images after the run.

Run `bun run example:e2e:rivet-managed-sessions --image <Rivet image@sha256:...>` to run one client, installed from the packed SDK and CLI, against a Rivet controller and an E2B controller. It covers a turn that writes and reads a file, reconnecting by session ID from new processes (CLI and SDK), sibling sessions with private histories, a retried request after a lost reply, canceling one chat while the other continues, another tenant's 404s, the provider inventory, and the `operation.unsupported` refusals on Rivet.

Run `bun run example:e2e:e2b-managed-sessions --image <Rivet image@sha256:...>` to qualify the same contract on [self-hosted E2B](e2b-rivet.md) with the reference consumer. Set the E2B settings from `example:e2e:e2b-rivet` and set `POCKETCODER_E2B_HOST_IP` to an address the E2B VMs can reach. The check covers queueing before placement, a replayed acceptance, canceling one queued request, an old feed cursor, owner capacity, sibling and cross-owner placement, a generated file read after its VM is gone, and history and attachments that survive compute replacement.
