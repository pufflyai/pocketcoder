# HTTP API

Base path `/v1`, JSON only, UUIDv7-style identifiers, RFC 3339 UTC
timestamps. The generated OpenAPI document is served unauthenticated at
`GET /v1/openapi.json`; `GET /livez` is the process liveness probe and
`GET /readyz` reports database, schema, reconciliation, coordinator and the other readiness checks, with `reasons` for a failing check that can name its cause (see [deployment](deployment.md)).
It also reports unresolved content cleanup and the external admission hook. See
[health probes](deployment.md#health-probes) for which probe to wait on, and
[verifiable cleanup](cleanup.md) for workspace purge, principal-key
administration, and isolated backup replay. A managed session has separate
close and purge calls: close stops it and keeps its history, and purge deletes
it with every workspace it used (see [session purge](managed-session-work.md#purge)).

## Authentication

Every `/v1` route (except the OpenAPI document and the agent connect
endpoint) requires a machine key:

```text
Authorization: Bearer pkt_<key-id>_<secret>
```

Keys belong to principals and can be revoked instantly. Public issuance requires
explicit scopes and expiry. Effective scopes and template grants intersect the
principal's live grants on every request. A restricted key on an admin principal
does not inherit admin. Stored legacy keys with empty scopes inherit live scopes;
new public keys always have a nonempty scope set. Workspaces and managed sessions
belong to the principal that created them. Another principal gets `404` for
them, as if they did not exist. See [tenants on one controller](security.md#tenants-on-one-controller).
Failures return the stable error envelope used everywhere:

```json
{ "error": { "code": "auth.invalid_key", "message": "…", "request_id": "uuid", "details": {} } }
```

Secret values, SQL/provider errors, and stack traces never appear in errors.

## Preview and display sessions

`POST /v1/workspaces/{id}/previews/{name}` needs `previews:open`.
`POST /v1/workspaces/{id}/display` needs `display:view`; `control: true` also
needs `display:control`. Both return `{ url, expires_at }`. Preview names and
display mode come from the workspace's immutable template.

Supply `session` with one of these modes:

| Session | Use | Cookie and framing |
| --- | --- | --- |
| `{ mode: "local" }` | Loopback HTTP controller; this is the default | Host-only, HttpOnly, SameSite=Lax; framing denied |
| `{ mode: "top_level" }` | Public HTTPS view in its own tab | Secure `__Host-pc-view`, HttpOnly, SameSite=Lax; framing denied |
| `{ mode: "embedded", parentOrigin: "https://app.example.org" }` | One configured parent application | Secure `__Host-pc-view`, HttpOnly, SameSite=None, Partitioned; only the exact parent and the view itself may frame it |

The SDK accepts `{ session }` in `client.previews.open(id, name, options)` and
`client.displays.open(id, control, options)`. Mint on your application's backend;
keep its finite machine key there. Do not put a machine key in an iframe or a
workspace. A hosted preview with a [grant](preview-grants.md) uses the grant's
expiry for both the one-use URL and the browser session. Other links expire
after 60 seconds and their sessions last at most one hour. All views exchange
the token before loading content and end by key expiry or the workspace deadline.
Revoke, disable and grant loss close active streams;
reconnect checks current authority.

A preview carries ordinary HTTP and WebSocket traffic, such as a development
server's reload socket, on every driver including E2B. It ends when the
workspace ends; a replacement workspace needs a new preview. See
[website previews on E2B](e2b-rivet.md#website-previews).

Set `POCKETCODER_PUBLIC_VIEWS` to JSON on the controller, for example:

```json
{
  "apiOrigin": "https://api.example.org",
  "origin": "https://views.example.net",
  "parents": ["https://app.example.org"],
  "trustedIngress": ["127.0.0.1"]
}
```

The API, parent applications and public views must use different registrable
domains from the views. A registrable domain is the name a tenant can own, such
as `example.co.uk`; private public suffixes such as `github.io` also count.
Point wildcard view DNS and TLS at the controller ingress. Only listed ingress
peer addresses or ranges, such as `10.244.0.0/16`, may supply `X-Forwarded-Host`
and `X-Forwarded-Proto: https` (or `wss` for WebSocket upgrades). List a range only when network policy lets
nothing but the ingress reach the controller. Other forwarding headers cannot
select the public origin. Cookies have no Domain
attribute. Platform cookies and authorization headers never reach workspace
services. Unsafe requests and browser sockets require the exact view Origin.
The reserved display host serves trusted viewer assets only.

An embedded view first checks its cookie at a clean URL. When cookies are
blocked, it shows an explicit message and sends
`{ type: "pocketcoder.view_unavailable" }` to its bound parent. Accept this
message only when both `event.origin` equals the returned view origin and
`event.source` equals your iframe's `contentWindow`.

Always provide an **Open in a new tab** link. Point it at an authenticated route
on your application backend with `target="_blank" rel="noopener noreferrer"`.
When clicked, that route mints a fresh `top_level` session and redirects to its
one-time URL. This keeps the fallback fresh and starts a real top-level
navigation, including in browsers that block third-party cookies. Do not reuse
the iframe token or a saved fallback URL. Partitioned-cookie support varies
with browser settings; use the fallback when the cookie check fails.

Run `bun run example:e2e:embed --keep` for Chromium and Firefox with third-party
cookies blocked. The fixture uses separate HTTPS domains, real Docker Chromium
frames, and a fresh top-level fallback. It uses a temporary self-signed
certificate in its test contexts and removes its workspace afterward.

### Hosted account sessions

A managed account has its own API and view hosts. The manager returns them as
`api_origin` and `view_origin`, for example:

```text
api_origin   https://0f6c3b5e9d0a4c618f3e6b2a1c9d7e40.pocketcoder.datazine.app
view_origin  https://0f6c3b5e9d0a4c618f3e6b2a1c9d7e40.embed.kaset.dev
```

The operator sets the allowed embedding parents when creating the account. Your
backend calls the account API with its finite key; the returned view URL is on
the account's view zone:

```ts
const client = new PocketCoderClient({ baseUrl: account.api_origin, apiKey: finiteKey });
const { url } = await client.displays.open(workspaceId, false, {
  session: { mode: "embedded", parentOrigin: "https://app.example.org" },
});
// url: https://<workspace>-display.0f6c3b5e9d0a4c618f3e6b2a1c9d7e40.embed.kaset.dev/.pc/open?token=…
```

Put `url` in the iframe and keep the **Open in a new tab** fallback described
above. The PocketCoder session cookie works only on its own view host. Another
account's view zone, the API host and hosts outside the account zones do not
accept it. Removing the account's namespace removes its hosts, certificate and
DNS records, so old sessions stop working.

All accounts' view hosts share the `kaset.dev` site. A workspace page can set a
cookie for `kaset.dev` that browsers also send to other accounts' apps. Do not
rely on app cookies being private to one account until `embed.kaset.dev` is on
the Public Suffix List.

## Principals and keys

```text
GET   /v1/principals                  principals:admin → { items: [...] }
POST  /v1/principals                  principals:admin → principal (201)
GET   /v1/principals/{id}             principals:admin → principal
PATCH /v1/principals/{id}             principals:admin → principal
GET   /v1/principals/{id}/keys        keys:read → { items: [...], next_cursor }
POST  /v1/principals/{id}/keys        keys:write → { key, token } (201 or replay 200)
POST  /v1/principals/{id}/keys/{keyId}/rotate keys:write → { key, token } (201 or replay 200)
GET   /v1/keys/expiring?within_hours=168 keys:read → { items: [...] }
GET   /v1/keys/metrics                keys:read → Prometheus text
DELETE /v1/principals/{id}/keys/{keyId} keys:write → { revoked: true }
DELETE /v1/principals/{id}/keys       keys:write → { revoked: true }
```

Create accepts `{ name, scopes, templates }`. Patch accepts optional `scopes`,
`templates` and `disabled`; supply at least one. ID and name cannot change.
Names are unique (`principal.name_conflict`, 409). The caller cannot edit itself.
A constrained caller can only create, see or change principals within its current
scope and template grants. Stronger targets are hidden or rejected. Disable and
issuance serialize: disabling revokes all target keys before returning, and
re-enable does not restore their validity.

Key issuance accepts `{ request_id, scopes, expires_at, templates?,
managed_principal_ids? }`. Scope/template grants must fit both current caller and
target. Expiry must be in the future and cannot exceed the caller key's expiry.
Explicit owner admin may issue bounded admin or recovery keys. A
`principals:admin`-only key cannot issue keys. Recovery issuance requires exact
existing target UUIDs and only `keys:read`, `keys:write`, `workspaces:recover`.
Existing delegated keys keep their exact target grant for execution-key recovery;
they cannot mint administrative authority or target an administrative principal.

Issuance identity includes scopes, templates, expiry and target IDs. Reusing an ID
with changed input returns `idempotency.conflict` (409). Replay returns metadata
and `token: null`. To recover a lost response, list with `request_id`, revoke,
then issue a fresh request ID. Plaintext secrets never appear in inventory.
Rotation accepts `{ request_id, expires_at? }`. It issues a successor key for the
same principal with the old key's scopes, templates and target IDs. The old key
stays valid until you revoke it. Without `expires_at`, the successor keeps the old
key's lifetime, capped at the calling key's expiry. An explicit `expires_at` past
the calling key's expiry is rejected. Only an active key with an expiry can be
rotated. Rotation uses issuance authority: an owner key, or an automation key whose
`managed_principal_ids` names the principal. Replays reconcile like issuance, even
after the old key was revoked.

`/v1/keys/expiring` lists active keys (not revoked, not expired, principal
enabled) that expire within `within_hours` (default 168, at most 8784), soonest
first. Each item is a key resource plus `principal_name`. `/v1/keys/metrics`
serves the gauge `pocketcoder_principal_key_earliest_expiry_seconds` with
`principal_id` and `principal_name` labels: the Unix time when each principal's
first active key expires. Both show only principals the calling key may administer.

The SDK exposes `client.principals.create/list/get/update` and `client.keys`,
including `client.keys.rotate` and `client.keys.expiring`.

## Controller secrets

```text
PUT    /v1/secrets/{name}   scope secrets:write → { name, type, updated_at, retired_at }
GET    /v1/secrets          scope secrets:write → { items: [...] }
DELETE /v1/secrets/{name}   scope secrets:write → retired metadata
```

PUT accepts `{ type: "registry", value: { server, username, password } }`, up to
64 KiB. Names contain 1–128 letters, digits, dots, underscores or hyphens and
start with a letter or digit. The server encrypts values with its private data
folder key. Read APIs return metadata only. DELETE blocks future resolution;
a new PUT replaces the active configuration. Authority is checked again inside
the database transaction. Setup issuers accept
`{ type: "setup-issuer", value: { url, authorization, policy } }`. The URL must
use HTTPS without userinfo, queries or fragments. Runtime issuer types remain
unavailable. See [private-source setup](private-source.md).

A template uses `spec.imagePullSecret: "secretRef:<name>"`. Publishing such a
template also requires `secrets:write`; launching it uses the caller's normal
template grants. See [private images](templates.md#private-images).

## Templates

```text
GET /v1/templates             scope templates:read   → { items: [{name, version, digest, description?, status, provider}] }
GET /v1/templates/{name}      scope templates:read   → { name, versions: [...] }
GET /v1/warm-pools            scope admin            → { items: [...], metrics: {...} }
```

Only templates on the principal's allowlist are visible; others 404.

`provider` names the runtime that runs the template's workspaces and the
operations it lacks. One controller runs one provider, so every item shows the same value:

```json
{ "kind": "rivet", "unsupportedOperations": ["attachments", "previews", "terminals", "displays"] }
```

An E2B controller reports `{ "kind": "e2b", "unsupportedOperations": [] }`. See
[choose a runtime](templates.md#choose-a-runtime-rivet-or-e2b).

### Unsupported operations

A call for an operation the provider lacks fails with `409 operation.unsupported`.
`details` names the provider and the operation:

```json
{
  "error": {
    "code": "operation.unsupported",
    "message": "Workspaces on rivet do not support attachments.",
    "request_id": "…",
    "details": { "provider": "rivet", "operation": "attachments" }
  }
}
```

| Operation | Calls that check it |
| --- | --- |
| `attachments` | `PUT /v1/sessions/{id}/inputs/{inputId}`, `POST /v1/sessions/{id}/requests` with attachment IDs |
| `previews` | `POST /v1/sessions/{id}/previews/{name}`, `POST /v1/workspaces/{id}/previews/{name}` |
| `terminals` | `GET /v1/workspaces/{id}/terminal` |
| `displays` | `POST /v1/workspaces/{id}/display` |

The check depends only on the provider, so no retry or later state makes the
operation work. It runs before the session and workspace state checks and gives
the same answer for any session or workspace ID. A request without attachments
works on every provider. The SDK throws `PocketCoderError` with `code`,
`status` and `details`.

Template metadata identifies its immutable name, version, and digest. The native session producer supplies the conversation content.

`POST /v1/templates` accepts an inline `{ "manifest": ... }` or a pinned
`{ "git": { "url": ..., "revision": ..., "path": ... } }`. Use the full
40-character commit ID. Both forms require `templates:write` and a grant for
the template name. A new version returns 201, an identical publication returns
200, and changing the content of a published version returns 409. A template
that binds a credential issuer also requires `secrets:write`.

`POST /v1/templates/validate` accepts the Git form and returns the resolved
revision without publishing it. A missing commit, invalid recipe, or missing
E2B build for a new publication returns 400. Once published, validation returns
the stored provider build. A recipe that needs an unsupported provider feature
returns 409.

The list, named catalog, publication response and workspace `template` field
include `recipe` for Git-published versions. It contains the Git `source`,
workload `image`, runtime pin, required operation capabilities, CPU and memory
limits, and the `provider` with its base image, optional egress image, and
recorded E2B artifact and VM CPU, memory and disk size. The workspace's top-level `provider_artifact` reports the
artifact used by the launch once it exists. See the [Git recipe guide](git-recipes.md).

## Workspaces

### Create — `POST /v1/workspaces` (scope `workspaces:create`)

Requires an `Idempotency-Key` header.

```sh
curl -sS -X POST "$POCKETCODER_URL/v1/workspaces" \
  -H "Authorization: Bearer $POCKETCODER_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: task-018f6f0e" \
  --data-binary @- <<'JSON'
{
  "external_id": "your-task-uuid",
  "template": { "name": "claude-code-agent", "version": "1.0.0" },
  "launch_input": { "bootstrap_code": "opaque-single-use-value" },
  "source": { "kind": "git", "repository": "app", "revision": "main" },
  "metadata": { "source": "backend" }
}
JSON
```

```json
{
  "external_id": "your-task-uuid",
  "template": { "name": "claude-code-agent", "version": "1.0.0" },
  "launch_input": { "bootstrap_code": "opaque-single-use-value" },
  "source": { "kind": "git", "repository": "app", "revision": "main" },
  "metadata": { "source": "backend" }
}
```

- Repeating the same `Idempotency-Key` with the same body returns the original
  workspace (`200` instead of `201`); a different body returns
  `409 idempotency.conflict`.
- `external_id` is unique per principal among nonterminal workspaces.
- `version` omitted → current active version, resolved once into an immutable
  snapshot.
- `launch_input` is opaque, size-limited by the template, delivered to the
  harness in memory, and erased server-side at readiness.
- A full queue returns `429 capacity.queue_full`.

### Read and cancel

```text
GET  /v1/workspaces                    scope workspaces:read    filters: external_id, state, template, metadata, created_after, created_before, limit, cursor
GET  /v1/workspaces/activity           scope workspaces:read    query: range (hour, day, week)
GET  /v1/workspaces/{id}               scope workspaces:read
POST /v1/workspaces/{id}/cancel        scope workspaces:cancel  idempotent; returns the current resource
GET  /v1/workspaces/{id}/changes       scope workspaces:read    query: after (change_cursor), wait (0..30 seconds)
GET  /v1/workspaces/{id}/logs          scope logs:read          query: cursor (opaque), limit
GET  /v1/workspaces/{id}/network-events scope network:read      query: cursor (opaque), limit
GET  /v1/workspaces/{id}/terminal-sessions scope terminal:read  query: cursor (opaque), limit
```

Activity defaults to the last 24 hours. It returns the current active count as
`running`, the maximum count in the range as `peak`, and the overall and
per-template count histories. Ready time runs from a workspace's recorded
readiness to its terminal time. A workspace that never becomes ready adds no
usage. Each point gives a Unix timestamp in milliseconds and the count until
the next point. For large histories, the series uses average counts within time
buckets to preserve total ready time. If the breakdown still exceeds the
response limit, the controller returns the aggregate series alone. The current
count and peak remain exact.

The controller reads only the caller's workspace history. An effective `admin`
grant or the explicit `workspaces:activity:all` grant enables the aggregate
across owners. The latter grants activity only and requires `workspaces:read`.
Grant it only to administrators who use restricted sign-in credentials.

Use `pcd workspaces activity --range hour` or `client.workspaces.activity("hour")`.

`provider_artifact` names the exact provider build a workspace started from, such
as `{"kind": "e2b-template", "id": "<template ID>", "build": "<build ID>"}` on E2B.
The template name and version pick the recipe; this field records what it
resolved to at launch. It is `null` until the launch commits, and for providers
that do not record one.

States: `queued → provisioning → connected → ready`, followed by
`terminating → succeeded | failed | canceled | expired` or
`preserving → preserved`. Terminal states never reopen;
`reason_code` distinguishes clean exit, setup failure, registration timeout,
health failure, crash, provider loss, disconnect timeout, cancellation, and
deadline/idle expiry. `launch_refused` means the provider will never start the
workspace, for example a Kubernetes Pod that an admission policy, quota or Pod
Security denied. It fails within one scheduler sweep instead of waiting for the
start timeout.

Workspace resources include `provisioning_mode`: `warm`, `cold`, or `null` before admission. This is informational; `POST /v1/workspaces` remains unchanged and callers cannot select pool behavior.

Every workspace resource also includes the same `agent` object described under
Templates. It comes from the workspace's immutable template snapshot. Publishing
or retiring a template version does not change an existing workspace's agent
metadata. Create, list, detail, cancel and change-wait responses use this shape.

Workspace resources also include `network.state`: `disabled`, `starting`, `ready`, or `degraded`.
Network events contain the decision, transport, host, port, visible HTTP method/path (without the
query), matched rule, and reason. They never contain headers, bodies, credentials, userinfo, or
query strings. HTTPS records the CONNECT host and port only.

Every workspace resource includes a durable, monotonically increasing
`change_cursor` and an `agent_state` of `unknown`, `running`, or `stable`.
Consumers can replace status timers with a long-poll:

```sh
curl -s "$POCKETCODER_URL/v1/workspaces/$WS/changes?after=$CURSOR&wait=30" \
  -H "Authorization: Bearer $POCKETCODER_KEY"
```

The response is `{ "cursor": number, "changed": boolean, "workspace": {...} }`.
When `changed` is false, retry using the returned cursor. A state transition,
connection/health change, or agent `running`/`stable` change advances the
cursor and releases waiters. Cursors survive server restarts because they are
stored with the workspace. The single-active server uses bounded in-process
waiters after the initial durable cursor read, so an open long-poll does not
timer-poll the database.

A failed workspace includes a bounded `failure` object directly in the
resource and lifecycle event:

```json
{
  "reason_code": "child_exit_failure",
  "log_tail": "Traceback ...\nPermissionError: /home/agent/.pi\n",
  "log_tail_truncated": true,
  "last_log_seq": 42
}
```

The tail is at most 16 KiB, keeps UTF-8 and newline boundaries where possible,
and is diagnostic context rather than a substitute for the paginated logs
route.

`metadata` is a URL-encoded JSON object of exact string matches (up to 16
keys), for example `{"product":"acme","tenant":"t-7","user":"u-42"}`.
It is evaluated inside the authenticated principal boundary; it is a query
constraint, never an authorization substitute. `created_after` is inclusive
and `created_before` is exclusive.

## Agent UI messages

Rivet Pi agents call `send_a2ui` with one [A2UI message object](https://a2ui.org/reference/messages/).
PocketCoder carries it in a conversation message part. The event and the
retained history use the same message ID and payload.

```json
{
  "type": "a2ui",
  "message": { "version": "1.0", "createSurface": { "surfaceId": "review" } }
}
```

For a managed session, subscribe to `GET /v1/sessions/{sessionId}/a2ui` with
`sessions:read`. Each SSE event named `a2ui` carries a batch of `messages`
with A2UI parts and a `cursor`. Reconnect after that batch with its cursor
in `Last-Event-ID` or `after`. The workspace conversation stream and the
managed conversation snapshot also carry the parts.

The SDK's `client.sessions.a2ui(sessionId, { after: cursor })` yields the
same batches. Apply each message ID once across live updates and history.
Render the payload in the client. To send a UI action back, submit a new
request to the same session using `client.requests.submit` and pass the
serialized action in the request's `message` field.

## Durable conversation history

```text
GET    /v1/workspaces/{id}/conversation                         scope conversations:read
GET    /v1/workspaces/{id}/conversations                        scope conversations:read
GET    /v1/workspaces/{id}/conversations/{conversation_id}      scope conversations:read
GET    /v1/workspaces/{id}/conversations/{conversation_id}/live scope conversations:read
DELETE /v1/workspaces/{id}/conversations/{conversation_id}      scope conversations:delete
```

Each conversation is a JSON document of records written at turn boundaries, with
several conversations per workspace. See
[conversation history and request identities](conversation-identities.md#durable-conversation-history)
for records, live tails, retention, deletion, v2 identity receipts, and
compatibility.

## Session and request identity across restarts

A managed session keeps its `sessionId` for its whole life, across controller
restarts and compute replacement. Each request has a client-chosen `requestId`:

- Submitting the same `requestId` and body again returns the request that was
  already accepted. Nothing runs twice. Use this after a lost response.
- The same `requestId` with a different body fails with `409
  idempotency.conflict`.
- A request that is running when the controller restarts keeps running on its
  compute. After the restart, the controller reads its outcome from the
  producer and settles it once. Until then it keeps its last known state, or
  reports `checking_outcome` while the controller confirms it.
- A request ends as `completed`, `failed`, `canceled`, `interrupted` or `lost`.
  `lost` means the controller could not confirm what happened. It is never
  run again on its own.

The session history keeps every turn. Only completed turns become model
context when an agent starts fresh. See [managed sessions](managed-runtime.md#memory-and-credentials).

## Structured workspace requests

Use `POST /v1/workspaces/{id}/requests` with `requestId`, `conversationId`, `message`, and `files`. Reuse the exact IDs and body after a lost response. Read or list requests at the same resource. Cancel a request through its execution's targeted cancel endpoint.

Read canonical messages through `/conversations/{conversationId}`. Use `/conversation/open` for snapshots and `/conversations/{conversationId}/live` for live events. Render the returned text, tool, error, file, and A2UI parts. See [native structured sessions](agent-transport-decision.md).

## Service relay

The generic `/v1/workspaces/{id}/services/{service}/*` relay serves exact template-declared routes. Execution endpoints belong to the durable request owner.

## Interactive terminal

```text
GET /v1/workspaces/{id}/terminal                 scope terminal:attach  WebSocket upgrade
GET /v1/workspaces/{id}/terminal-sessions        scope terminal:read    query: cursor (opaque), limit
```

The WebSocket route is available only for an owned, `ready` workspace whose
template snapshot declares `terminal` and whose supervisor speaks workspace
protocol v4. The client sends JSON text messages containing either bounded
base64 input or terminal dimensions; the server sends `opened`, `output`,
`closed`, and reconnect `status` messages. No request carries a command or
argv: the supervisor starts exactly the template-declared command under a PTY.

Disconnecting the client detaches without ending the process. Reconnect with
`?session=<uuid>` to reuse the same PTY and replay its bounded recent output,
including after supervisor-socket churn. Input refreshes workspace activity;
output alone does not. Idle terminals and lifecycle transitions close the PTY.

The history response contains `session_id`, `workspace_id`, `key_id`, open
and close timestamps, `duration_ms`, close reason, exit code, and byte counts.
Terminal content is never persisted. Matching `workspace.terminal_opened` and
`workspace.terminal_closed` events are emitted through the signed outbox.

| Status | Code | Meaning |
|--------|------|---------|
| 409 | `workspace.not_ready` | Workspace is not ready |
| 409 | `terminal.session_limit` | The template's live-session limit is reached |
| 410 | `workspace.terminal` | Workspace has ended |
| 422 | `terminal.not_declared` | Template did not opt into terminal access |
| 426 | `terminal.protocol_unsupported` | Supervisor predates protocol v4 |
| 503 | `workspace.disconnected` | No live supervisor connection |

## Attached agent sessions

A managed session's agent can work in a workspace that another controller runs. For example, a
Rivet Pi session can read, edit and run commands in the checkout of an E2B dev machine. The two
keep separate lifetimes: stopping the dev machine never stops the session, and closing the
session never stops the dev machine.

On the controller that runs the workspace (the target controller):

```text
POST /v1/workspaces/{id}/attach-leases                   scope terminal:attach  body: {session, ttlSeconds?}
GET  /v1/workspaces/{id}/attach-leases/{leaseId}         scope terminal:attach
POST /v1/workspaces/{id}/attach-leases/{leaseId}/revoke  scope terminal:attach
POST /v1/attach                                          authenticated by the lease
```

Only a `ready` workspace whose template checks out a source can be attached to. The lease works
in that checkout (`root`, the source's mount target) and nowhere else. `ttlSeconds` is 30 to
3600 (default 900); the lease also ends at the workspace deadline and when the issuing key
expires. The token (`pal_...`) is returned once, by the create call. A lease's `state` is
`active`, `expired`, `revoked` or `ended` (the workspace was stopped, replaced or purged).

`POST /v1/attach` is for the controller that holds the lease. Its body is
`{session, operation}`, where `operation.op` is one of:

| Operation | Fields | Result |
|-----------|--------|--------|
| `describe` | | The workspace, its generation, `root` and `expiresAt` |
| `release` | | Revokes the lease |
| `exec` | `command`, `cwd`, `env?`, `timeoutMs?` (at most 10 minutes) | `exitCode`, `timedOut`, `stdout`, `stderr` |
| `read` | `path` | `contentBase64` (at most 8 MiB) |
| `write` | `path`, `contentBase64` (at most 8 MiB) | `{}` |

Paths and `cwd` must stay inside `root`. Commands run in the workspace container as the workload
user, and the whole process group is killed at the deadline. E2B supports these operations;
other providers answer `operation.unsupported`.

On the controller that runs the agent (the agent controller), the operator names target
controllers in `POCKETCODER_ATTACH_TARGETS`, a JSON object from a name to an `http(s)` origin:

```text
PUT    /v1/sessions/{sessionId}/target   scope sessions:write  body: {controller, workspaceId, lease}
GET    /v1/sessions/{sessionId}/target   scope sessions:read
DELETE /v1/sessions/{sessionId}/target   scope sessions:write
```

Attaching checks the lease with the target controller and replaces the session's previous
target, whose lease is revoked. Detaching revokes the lease. Responses never include the lease.
While attached, each turn's file and shell tools work in the target's checkout. Turns keep the
session's own history.

A tool call that cannot reach the target fails with a message the agent sees, and the turn still
completes:

| Status | Code | Meaning |
|--------|------|---------|
| 409 | `target.detached` | The session has no target |
| 401 | `target.lease_ended` | The lease expired or was revoked. Attach again with a new lease |
| 410 | `target.gone` | The workspace was stopped, replaced or purged. Attach to its replacement with a new lease |

The SDK has `attachLeases.create|get|revoke` and `sessionTargets.attach|get|detach`. The CLI has
`pcd workspaces attach-lease|attach-lease-get|attach-lease-revoke` and
`pcd sessions attach-target|target|detach-target`. `attach-target` reads the lease from a file or
standard input (`--lease-file -`), so it stays out of shell history.

## Workspace attachments

```text
PUT /v1/workspaces/{id}/attachments/{attachment_id}   scope attachments:write
```

Streams into private controller storage. `Content-Disposition` supplies a logical
filename, `Content-Length` supplies the exact size, and `X-Content-SHA256` supplies
64 lowercase hex characters. `Content-Type` defaults to `application/octet-stream`.
Zero-byte inputs are valid. Limits are explicit deployment settings; see
[immutable input storage](input-storage.md).

A new input returns `201` with an `InputObjectReference`:

```json
{
  "workspaceId": "e372d962-5cb5-4df3-bfc7-4957ce123205",
  "fileId": "c459d3dd-a9fb-439b-a090-ab849b089bca",
  "objectVersion": "sha256:<descriptor digest>",
  "name": "report.pdf",
  "mediaType": "application/pdf",
  "sizeBytes": 42137,
  "digest": "sha256:<content digest>",
  "visibility": "ready"
}
```

References contain no physical path. A same-ID/same-descriptor retry returns `200`
without consuming the body. Changed descriptors return `409 attachment.conflict`.
An in-flight owner returns `409 operation.conflict`; retry after it settles.
Capacity is reserved before body reads. Size or digest mismatch returns
`400 attachment.invalid`; per-file excess returns `413 attachment.too_large`.
Aggregate, file count or transfer exhaustion returns `507 storage.capacity_exhausted`.
Interrupted uploads return `503 attachment.interrupted`. Missing or corrupt canonical
bytes return `404 attachment.not_found` and require a new staging ID.

The workspace must be ready, owned by the caller and not being purged. A live
supervisor connection is not required. Upload activity updates the idle clock.
`attachments:write` is an explicit scope. Without configured trusted storage the
route returns `409 attachment.unsupported`.

The SDK hashes buffered bodies and sends the digest. Stream callers must supply
`sha256` before body consumption. Upload progress still reports consumed bytes.
`attachments.upload` now returns an immutable reference with `fileId`, replacing
the old workload path descriptor. CLI uploads send the same digest.

Send immutable input references with a structured request. The removed terminal message route does not accept attachments.

## Screenshots

`POST /v1/workspaces/{id}/display/screenshot` takes `{}` and requires
`display:view`. The workspace must be ready and declare a desktop or browser
display. A supervisor on protocol v11 captures the current display. The result
is a small output reference with `kind: "screenshot"`, `id`, `workspace_id`,
`content_type`, `bytes`, `digest` and `expires_at`. No image bytes appear in JSON.
Capture has a 10-second deadline and a 4 MiB PNG limit. At most four captures
run per controller and one per supervisor. A failed or canceled request may
have captured the display; inspect outputs before retrying.

`GET /v1/workspaces/{id}/outputs/{outputId}/content` requires `outputs:read`
and workspace ownership. It returns a private PNG download with `no-store`.
The reference also appears in the ordinary workspace outputs list.

```ts
const screenshot = await client.displays.capture(workspaceId);
const response = await client.outputs.download(workspaceId, screenshot.id);
const bytes = await response.arrayBuffer();
```

Before capture starts, the controller reserves 12 MiB plus 64 KiB from the
shared workspace, principal and instance storage quotas. This covers the
bounded image, database writes and upload staging. The full charge stays until
retention or purge removes the bytes. Limits use `POCKETCODER_MAX_RETAINED_BYTES`
and `POCKETCODER_MAX_RETAINED_BYTES_PER_PRINCIPAL`, with disk headroom checked
before admission. Excess capture returns `storage.capacity_exhausted`.

Screenshots expire after 24 hours. Expired bytes are unreadable immediately;
startup and the retention sweep delete them and release their reservations.
The admin storage prune endpoint also runs this sweep. Workspace purge deletes
screenshots with other workspace data. Publication rechecks the current key,
connection epoch and purge fence, so a late capture cannot restore deleted data.
Screenshots live in the private controller database and its backups. Restored
backups still apply retention deadlines and the existing purge journal.

## Attach, checkpoints, and restore

See [checkpoint and restore routes](checkpoint-api.md) for persistence,
conversation resume, and retention sweeps. Restore, recreate and resume accept
an optional `template_version` that moves the new workspace onto another
compatible version of the checkpoint's template; see
[restore onto a newer template version](checkpoint-api.md#restore-onto-a-newer-template-version)
for the compatibility rules and errors.

## Lifecycle events

When `POCKETCODER_EVENT_SINK_URL` is configured, every state transition is
delivered at least once from a transactional outbox with bounded exponential
backoff:

```text
POST <sink>   headers: X-PocketCoder-Event-ID, X-PocketCoder-Timestamp,
              X-PocketCoder-Signature: sha256=<HMAC(signing_key, timestamp + "." + body)>
```

Workspace events use `{ id, type: "workspace.<state>", occurred_at, workspace:
{ id, external_id, state, reason_code, agent_state, change_cursor, failure,
template, lineage, outputs } }`.
Checkpoint, restore, output, and `workspace.conversation_deleted` audit events
use the same signed outbox. Verify the signature and timestamp, deduplicate on
the event id, and poll nonterminal workspaces for convergence — delivery is
at-least-once, ordering is not guaranteed.

## Agent connect (internal)

`GET /v1/agent/connect` is the WebSocket endpoint used exclusively by
`pocketcoder-supervisor` inside workspaces. It authenticates with a one-time
registration secret (first connection) or a server-issued reconnect
credential — never with machine keys. Callers never use it.

## Queued admission and explicit conversation outcomes

Queued workspace responses expose bounded admission reasons through `reason_code`;
see [admission feedback](admission.md). The change cursor advances when the reason
changes and the reason clears on admission. Limits and termination proof remain
unchanged.

`POST /v1/workspaces/{id}/conversation/requests` accepts a caller-owned v2 request
identity under `conversations:write`. Replays return the same receipt; conflicting
input returns 409. History includes nullable message identities and explicit facts.
See [conversation identities](conversation-identities.md) for the request fields,
producer contract and the distinction between final text and terminal outcome.
`agent_state: stable` reports input readiness, not completed model work.

## Canonical workload contracts (G0)

The `pocketcoder.dev/v1` workload schemas are available from
`@pstdio/pocketcoder-contracts`. The SDK exports their public TypeScript types:
`WorkloadTemplate`, `WorkloadTemplateSnapshot`, `InstalledWorkload`,
`WorkloadCapability`, `WorkloadLimits`, `WorkloadDeployment`, `WorkloadOperation`,
`WorkloadExecutionReference`, `WorkloadAcceptance`, `WorkloadCancel`,
`InputObjectReference`, `AcceptedInputManifest`, `ExportObjectReference`,
`WorkloadExportReference` and `CredentialSlot`.

These are contracts for the later runtime gates, not new HTTP endpoints in G0.
`POST /v1/templates` and startup import currently reject canonical workloads.
The offline validate/render commands accept them. See the
[owner map and complete example](templates.md#canonical-workload-templates).

An execution reference identifies workspace, runtime incarnation, owning process
or conversation request, and stable request ID. Acceptance freezes the caller,
template and adapter digests, operation, structured input, ordered input manifest,
and binding-set digest into one fingerprint. Transport reconnect does not change
that identity. Cancellation names the exact execution and a stable cancel ID;
workspace-wide cancellation is a separate advertised scope.

Input references identify immutable versions, logical names, media types, bytes,
digests and availability. Accepted manifests permit only unique ready objects from
the execution's workspace and incarnation. Their digest covers their exact ordered
contents. Public references carry no host or PVC paths. Export references identify
the execution and immutable objects, manifest digest, completeness/errors,
publication time and finite expiry. Collection reads retained objects; it does not
turn a live output path into evidence or control compute teardown.
An export's digest freezes its execution, ordered objects, completeness and errors.
Publication availability (`published`, `unavailable`, `expired`) is separate from
completeness (`complete`, `partial`, `lost`) and does not change that digest.

`InstalledWorkload` is trusted driver/registration evidence, never caller input.
`workloadAdmission` checks it against template requirements and deployment ceilings.
Format support from `inspectTemplateSnapshot` alone does not establish installed
capabilities. Existing process/request, transfer/output, lease and preview owners
remain responsible for enforcing these contracts; no parallel scheduler is added.

## Durable execution boundary

These routes require workspace ownership and `services:relay`:

```text
GET  /v1/workspaces/{id}/execution-runtime
POST /v1/workspaces/{id}/executions
GET  /v1/workspaces/{id}/executions/{requestId}?owner=process&incarnationId=...
POST /v1/workspaces/{id}/executions/{requestId}/cancel
```

Read `execution-runtime` to obtain the observed incarnation, pinned canonical
snapshot, and installed producer descriptor. It returns no credentials or physical
storage paths. Missing installed evidence fails closed. Canonical workspace creation
and complete profile qualification remain separate from this start boundary.

Start accepts `{acceptance, conversationIdentity?}`. `conversationIdentity` is required
for `conversation-request` work. Omitting it returns HTTP 400 before accepting an
execution or pinning inputs. Process work does not need this field. Use the exported
`WorkloadAcceptanceSchema` and `digestOf` to hash every acceptance field except
`fingerprint`. The fields are `execution` (workspaceId, incarnationId, owner,
requestId), `callerPrincipalId`, `templateDigest`, `adapterDigest`, `operation`,
`input`, `inputs`, and `bindingSetDigest`. The manifest digest covers workspaceId,
incarnationId, and the ordered objects. Select exact published file references;
empty inputs still have an explicit manifest. This boundary accepts an explicit
empty binding set and rejects templates with credential slots until binding
verification is installed. Never put credentials in operation input.

Start returns `201` for new intent and `200` for a retry. Changed fingerprints
conflict with `409 operation.conflict`. Acceptance does not prove dispatch.
Observation returns the persisted phase and timestamps. For a finite process,
`outcome` contains the exact process fact: exit code or signal, process-group ID,
claim/start/end times, and its execution reference. `unknown` and `lost` are not
successful empty results. Collection and retained exports have separate owners.

Only the controller dispatcher claims accepted work. Input projection publication
finishes before the envelope is sent. The supervisor claims locally before spawn.
Capable producers reconcile lost replies with the same ID; proven absence permits
repeating deduplicating accept. A replaced runtime or a weak producer's ambiguous
reply never causes automatic replay. Terminal facts are persisted before they are
acknowledged. A lost acknowledgment is retried from the durable terminal record.
Launch and proven-absence replay require valid authority, deadline and input pins.
Once work is claimed, lookup and targeted cancellation keep their authority over
that exact live incarnation even if canonical input bytes become unavailable.
Input loss alone does not replace a live producer result with `lost`.
Request IDs can repeat in different workspaces. Input pins use the caller and the
full execution reference, so finalizing one execution does not release another.

Dispatch transport runs outside coordinator safety sweeps. Ordinary work has a
bounded queue; cancellation and its terminal acknowledgement use a separate lane.
Service cancellation has one reserved relay slot even when ordinary relay slots
are full. Maintenance waits for admitted dispatch work. Purge fences its workspace
and drains that workspace before deleting input storage.

Cancel accepts `{execution, cancelId, scope: "operation"}`. An undispatched
operation settles without spawn. A dispatched finite process receives TERM at its
owned process group, followed by KILL within the canonical template's
`limits.finalizationSeconds` bound, measured from accepted cancellation. Repeating cancel preserves its identity and target. A terminal operation
wins over a late cancel. The terminal process receipt waits until group writers
stop, including after ordinary leader exit, while preserving the exact leader
exit result. Workspace cancellation still stops the workspace and its
services; operation cancel does not stop workspace-lived infrastructure or certify
revocation of an external service call. The producer receives the original UTC
cancellation deadline, so queued delivery cannot restart the grace. This assumes
aligned controller/runtime clocks; the qualified Docker fixture shares its host
clock. Other providers must qualify this assumption with their runtime profile.

A service adapter can implement `pocketcoder.execution/v1`. Its pinned template
must declare buffered POST routes `/executions/accept`, `/executions/lookup`,
`/executions/cancel`, and `/executions/ack`. All four routes are required even for
weaker producers. The controller checks them before acceptance and each dispatch
claim. Missing routes, wrong methods, and streaming responses cause a conflict
before producer acceptance. Admission checks the full UTF-8 encoded envelopes
against each route's request byte limit, including conversation identity and the
trusted input-directory field when files are present. An oversized envelope returns
HTTP 413 before intent or input pins are stored; a later smaller request can still
be accepted. Transport retains the same limit as a final guard. Accept receives the start envelope and
an optional trusted `inputDirectory`. Lookup receives `{execution}`; cancel receives
the public cancel envelope plus its acceptance `fingerprint`; acknowledgment receives `{execution, fingerprint}`.
Replies use `ProducerObservationSchema`: either `{execution, phase: "absent"}` or
`{execution, fingerprint, phase, outcome}` with accepted/running/terminal/canceled.
A 4xx reply to accept refuses that execution. The controller asks a producer with
`request-lookup` whether it holds the request anyway. If not, or if the producer has no
lookup, the execution is settled as `terminal` with outcome
`{refused: {status, message}}` (the reply body, at most 500 characters) and finalized
without an acknowledgment. It is never resent, and the conversation can continue. Other
failures leave the outcome open; dispatch retries them immediately once, then after
2 seconds, doubling to 5 minutes.
Keep terminal facts until acknowledgment, retain deduplication receipts for the
incarnation, and make acknowledgment idempotent. Installed capabilities govern
safe redispatch and target-aware cancellation. Plain HTTP or a declared package
version does not establish those capabilities. Without `parallel-conversations`,
a producer receives one conversation request per workspace at a time. An adapter
that advertises it with `request-lookup` and `deduplicated-accept` must accept,
look up, cancel and acknowledge requests from different conversations
concurrently. Size input projection capacity for those concurrent requests: when
it is full, the request waits and is resent as capacity frees. A wait longer than
five minutes is reported as unhealthy.
