# Security model

Off-node account recovery keeps its storage configuration and separate archive
encryption key outside the controller data folder and all workspaces. The manager
retains source container exit proof before fresh-volume writer transfer. Recovery
stays private until the current independent deletion and revocation journal is
acknowledged and replayed. See [off-node account recovery](off-node-account-recovery.md)
for configuration, operator steps and hosted acceptance limits.

pocketcoder runs model-driven code in isolated workspaces. The security model
starts from one assumption: **anything a workspace can read will eventually be
read** — by the coding agent debugging itself, by code the agent writes, or by
a prompt-injected turn. Agents dump their environment into transcripts, and
transcripts are durable. Design so that none of this matters.

## The workspace is one trust zone

There is no security boundary *inside* a workspace. The harness, its plugins
and hooks, and every process the agent spawns share one uid, one filesystem,
and one environment — and harnesses load executable configuration (MCP server
definitions, hooks) from the workspace the agent writes to, so even a
harness-vs-tools split would not hold. Treat the whole workspace as a single
zone with the agent's authority, and place controls at its edges: the control
channel, the egress firewall, and the deployment's model gateway.

## Terminal access is template-owned

Interactive terminal access does not add caller-supplied command execution.
The immutable template selects one command, cwd, and environment; callers with
`terminal:attach` can only exchange PTY input, output, and resize messages
with that command. Use a separate `terminal:read` scope for session audit
metadata. PocketCoder records who opened a session, timestamps, exit status,
and byte counts, but never persists terminal content.

## Long-lived tokens are the failure mode

A leaked credential is an incident only if it outlives or out-scopes the place
it leaked from. The rule for every credential a workspace can read:

1. **One door** — it works against exactly one endpoint (e.g. the deployment's
   model gateway), nowhere else.
2. **No extra authority** — presenting it grants nothing beyond what the
   workspace's declared policy already allows.
3. **Dies with the workspace** — it expires or is revoked at teardown, so
   there is nothing to rotate after a compromise.

What this prevents is not hypothetical: given a standing gateway bearer in its
environment, a workspace agent has re-encoded an uploaded document as images
and POSTed them directly to the model endpoint — bypassing the harness's
text-only request path — and printed the bearer itself into the durable
transcript while debugging. Every part of that is ordinary agent behavior. The
only mistake was the credential's lifetime and scope.

Hiding a credential from the agent does not substitute for scoping it. A
supervisor that holds a hidden token and attaches it automatically hands the
agent the same authority with less friction — the channel is the capability,
not the token. Scope the channel; assume the token is public within the
workspace.

## Principal and key administration

`admin` is explicit owner authority. A restricted key on an admin principal has
only its effective grants. `principals:admin` permits management within those
grants, without self-edit or access to stronger targets. Scope and template
reductions take effect on the next request. Disabling atomically revokes all keys;
re-enable requires new keys.

Owner and operator keys stay outside workspaces. Public owner issuance creates
bounded admin credentials or recovery keys for exact target IDs. Recovery keys
may reconcile disabled targets, but cannot mint administrative credentials.
The issuer's remaining lifetime bounds public issuance. Secrets are returned
once; lost responses require inventory, revocation and a fresh request ID.

Principals declared in the controller's principal file (`POCKETCODER_PRINCIPALS_FILE`)
are managed by the controller itself. It issues their keys with its own authority
and writes each token only to the declared file or Kubernetes Secret, never to
logs, process arguments or Git. Managed principals cannot hold `admin`. See
[GitOps bootstrap](deployment.md#gitops-bootstrap).

Controller-only local bootstrap services create a bounded first owner, replace
owner credentials atomically, and issue the same constrained recovery keys. They
are intended for the protected local admin socket. PC-60 supplies that socket and
its mode 0600 boundary; no HTTP route exposes local bootstrap authority.

## Rotating machine keys

Every machine key expires, and no key can outlive the key that issued it. Rotate
with an overlap, so the consumer never holds an expired or revoked key:

1. **Issue a successor.** `pcd keys rotate --principal-id <id> --id <old-key-id>
   --request-id <operation-id>` (or `client.keys.rotate`) issues a new key with
   the old key's grants. The old key stays valid. Without `--expires`, the new key
   keeps the old lifetime, capped at the calling key's expiry.
2. **Switch the consumer.** Write the new token to the consumer's secret store and
   let the consumer reload it. Both keys work while it rolls over.
3. **Revoke the old key.** `pcd keys revoke --principal-id <id> --id <old-key-id>`.

Who may rotate:

- an **owner** key (`admin`) may rotate any key;
- a dedicated **automation key** may rotate keys of the principals it names. An
  owner issues it on its own principal with only `keys:read` and `keys:write`
  and `--manage-principals <id,...>`. It cannot rotate administrative principals
  or mint administrative scopes, and the keys it issues expire no later than it
  does. Rotate the automation key itself with an owner key.

Saving the request ID before rotation makes a lost response safe: repeating the
same request returns the same key without its token. Then revoke that key and
rotate with a new request ID.

### GitOps consumers

A GitOps consumer keeps tokens out of Git. Two options:

- **Managed principals.** Declare the principal in the controller's principal
  file (see [GitOps bootstrap](deployment.md#gitops-bootstrap)). The controller
  rotates the key before it expires, rewrites the declared secret target, and
  revokes the old key after the overlap window.
- **External rotation job.** Run a scheduled job that holds an automation key in
  its own secret store. Each run: `pcd keys expiring --within-hours 240`; for
  each key of a principal it manages, rotate it, write the new token to the
  consumer's Secret (never to Git, process arguments or logs), wait for the
  consumer to reload, then revoke the old key.

### Alerting on expiry

`GET /v1/keys/metrics` (scope `keys:read`) serves the gauge
`pocketcoder_principal_key_earliest_expiry_seconds{principal_id,principal_name}`.
Scrape it with a key that has only `keys:read`. Alert well before the earliest
expiry, for example:

```text
pocketcoder_principal_key_earliest_expiry_seconds - time() < 7 * 86400
```

The gauge reports the earliest active key. An old key left unrevoked after a
rotation keeps the alert firing, which is the reminder to revoke it.

## Credential inventory

Principal-constrained operator keys can enumerate, reconcile, and revoke keys
and purge disabled principals through public APIs. Their explicit target grants
and restricted scopes stay outside workspaces. See [verifiable cleanup](cleanup.md)
for the permission model, content inventory, and backup replay rules.

| Credential | Holder | Lifetime rule |
|------------|--------|---------------|
| Machine keys (`pcd keys issue`) | Operator backends, never workspaces | Require a future `--expires <ISO8601>` within the issuer lifetime; rotate with `pcd keys rotate` before expiry |
| Workspace registration secret | Supervisor | Single-use, spent at connect |
| Reconnect credential | Supervisor | Memory-only, never touches the workspace filesystem |
| Git/source setup lease (`secretRef:`) | Setup process | Bound to the workspace, template and repository; at most five minutes; revoked before the harness starts |
| Attach lease (`pal_...`) | The agent session's controller, never a workspace | Bound to one agent session, one workspace generation and the issuing key; 30 seconds to one hour, and never past the workspace deadline; ends when the workspace stops, is replaced or purged |
| Runtime issuer credential | Workspace memory storage | Per-workspace, at most five minutes or the earlier workspace deadline; renewed only while active, revoked at cleanup |

## Model access is a gateway concern

PocketCoder does not operate a model gateway or manage model usage. A deployment
provides the gateway, and it is the only place provider API keys, model choice,
token limits and model spend are enforced. Reference deployments use
[agentgateway](https://agentgateway.dev/); the repository also includes a
[single-session example](../deploy/digitalocean/PI.md). Because the workspace is one trust
zone, the gateway must not assume requests come from the harness — agent-written
code can reach it with the same credential. Enforce policy per *workspace
identity* so that this does not matter:

- allowed models, and modalities (reject image parts for text-only use — this
  alone blocks the document-exfiltration replay above);
- request size and rate limits;
- a hard token budget per workspace;
- per-request attribution and audit.

When the envelope is identical for every caller inside the workspace, direct
gateway use stops being an escalation: it is capability-equivalent to the
harness's own turns. That is the goal — make misuse worthless, not impossible.

The residual risk no gateway removes: data the model legitimately reads can
leave inside legitimate turns. Size, rate, and budget limits bound it; audit
exposes it; nothing eliminates it.

## Controller registry authority

Registry passwords stay on the controller. The secret API stores authenticated
encryption bound to the secret name, type and immutable version. It returns
metadata only, including after updates and retirement. Templates carry a named
reference and a pinned image, never the password. Binding a reference to a
published template requires `secrets:write` as well as template authority.

Docker passes registry authentication only to its local daemon socket and
writes no pull config. Kubernetes passes it to the kubelet through an owned
pull Secret, never through a workspace volume or environment. Workspaces have
no Kubernetes service account token. Registration and all launch cleanup paths
remove the pull Secret. Runtime and source references cannot read controller
pull Secrets, including those owned by other workspaces. Retiring a name blocks
future resolution.

## Private source authority

Source credentials come from stored HTTPS setup issuers. The controller records
request identity before minting, and keeps plaintext out of the database and
logs. The supervisor stops setup at credential expiry and clears its copy before
agent startup. The controller confirms issuer revocation before startup and
checks delivered, closed authority again in the readiness transaction.

Lost mint replies remain owned requests. Restart, failed setup, retirement and
termination retry revocation against the original encrypted issuer version.
An uncertain mint cannot be declared expired without an acknowledged expiry.
See the [private-source recipe](private-source.md) for the issuer contract and
real Docker/Kubernetes validation. Runtime issuer types remain disabled.

## Container engines for CI jobs

A CI job's template can ask for its own Docker engine (`containerEngine`, see
[templates](templates.md)). Only the E2B driver gives one, and the boundary is
the job's own Firecracker VM:

- The engine is a privileged Docker-in-Docker container on the VM's own Docker.
  A job that uses it can become root **in its VM**. Treat the whole VM as the
  job's trust zone.
- No host, worker, orchestrator or controller Docker socket is ever used. The
  engine, its containers, networks, volumes and images live in the VM and end
  with it. Two jobs never share an engine.
- E2B's network rules run on the worker, outside the VM, so root in the VM does
  not lift them: private addresses stay blocked except the controller's agent
  listener. The in-VM egress companion would not hold against root, so a
  `restricted` template cannot ask for an engine.
- What the VM holds is already the job's: its launch input, its checkout and its
  outputs. The source setup lease is revoked before the job starts. The E2B team
  key, controller keys and issuer tokens never enter the VM.
- Root in the VM can write anything into the job's output folders. The
  controller already treats outputs as untrusted: it copies only regular files
  and folders within the export limits and never follows a link.
- The job's result is only as trustworthy as the job, as before: a job that can
  run code can also report any exit code.

Docker and Kubernetes refuse such a launch, because there the engine's
privilege would reach a shared host or node.

## Handling secrets a template needs

Classify by when the secret's authority is exercised, and by whom:

- **By the platform at launch** (clone credentials): deliver in memory over
  the control channel, consume during setup, gone before the harness starts —
  the same pattern launch input uses. Prefer this over any file mount.
- **By the platform on request** (a future push/publish flow): expose a
  narrow, policy-checked action the agent can invoke; the credential stays
  outside the workspace.
- **By agent code at runtime** (a database the code under test connects to):
  it cannot be hidden from the reader. Make the backing resource ephemeral and
  workspace-scoped instead, and revoke it at teardown.

## Runtime renewal

Use a typed runtime issuer and read its credential file on each resource request.
The supervisor replaces the file during renewal and stops the agent at expiry
if renewal fails. Preserve, purge and termination fence renewal and wait for
revocation or recorded expiry. Restored workspaces receive fresh authority.
See the [runtime issuer recipe](runtime-credentials.md) for configuration, the
HTTPS issuer contract, and the real Docker/Kubernetes validation command.

## Immutable inputs

Canonical input bytes live in a private controller root outside every workload
mount. Descriptors and ordered manifest pins live in PGlite. Workload sidecars,
home files, permission bits and self-reported hashes never grant input authority.
The controller reserves capacity before reading bodies, verifies declared size and
digest, syncs publication and commits readiness only after bytes are durable.

Lost or corrupt canonical storage marks an input unavailable and blocks dispatch.
Restore requires new staging references. Retention cannot remove pinned inputs;
finalization releases pins, then the unreferenced retention clock applies.
Docker's optional daemon-host publisher enforces read-only projections from
container creation. It checks resolved mount evidence and rejects nested mounts,
backing aliases and image target aliases. Canonical roots and receipts stay outside
all workload mounts. Publication requires verified pinned objects and a complete
atomic copy. Kubernetes projection and operation dispatch fencing remain separate
owners; attachment-bearing legacy messages are rejected until those owners are
installed. See
[immutable input storage](input-storage.md) for configuration, retries and recovery.

## Durable cloud preview authority

The consumer authorizes its users and supplies opaque subject/access-revision
values. A cloud browser session requires a durable grant bound to the issuing key,
principal, exact workspace/incarnation and declared preview names. By default the initial
lease lasts at most 60 seconds. With `lifetime: "ceiling"`, the one-use URL
and browser session can last until the grant ceiling, bounded by key and
workspace expiry. Renewal cannot widen scope or revive an expired or
revoked ID. Revocation commits before active stream closure; pending closure is
reported until local tracked streams end. HTTP and WebSocket authority checks run
every 250 ms, with separate expiry timers when authority reads stall. See
[preview grants](preview-grants.md) for the API and measured closure tests.

A new incarnation requires a new grant and origin. Existing tokens and cookies
never acquire replacement-workspace access. Grant renewal and passive browser
traffic do not extend workspace lifetime. A workspace deadline extension cannot
extend previously minted browser or application credentials.

## Session recovery points

A managed session's recovery point holds only its session directory. Credential
files, supervisor state and memory stay out of it, so restore installs fresh
leases for the new compute. Upload and restore grants are one-use bearer tokens
scoped to one point, kept in producer memory and stored by the controller only as
a SHA-256 digest. They expire after an hour. The controller checks the archive's
point, workspace and template before keeping it.

An agent can still write a secret into its session directory. That file is
saved like any other, so give agents only expiring, session-scoped credentials.

On Rivet, the worker process holds the grants; they never enter the agentOS VM.
The worker copies the session folder into a private (mode 0700) temporary folder
while it saves or restores it, and deletes the copy right after. Lease files live
outside the session folder, so a point never holds one. A new actor gets fresh
leases for its new generation; the old generation's leases are revoked at the
issuer. An actor that the Engine restarts without its launch input, or whose
reconnect the controller refuses, destroys itself and its storage, so a stale
actor cannot keep or replay a session.

## Attach leases

An attach lease lets one agent session on another controller work in one workspace's checkout.
It is the same authority as a terminal: issuing one needs `terminal:attach`, and the issuing
key must still hold that permission on every call.

- **Who holds it.** Only the agent session's controller. It stores the token and sends each
  turn's tool calls with it. The agent's workspace gets a grant that works only for its session's
  current turn on its current compute, and only through its own controller. The target workspace
  never sees the lease. The target controller stores only a digest.
- **What it reaches.** One workspace generation and paths inside its source checkout. Commands
  run as the workload user in the workload container, with the workload's own environment.
  Provider credentials, such as the E2B API key, stay on the target controller.
- **When it ends.** At its expiry (at most an hour, and never past the workspace deadline or the
  issuing key's expiry), when it is revoked, when the session detaches or attaches elsewhere, and
  as soon as the workspace stops, is replaced or purged. A replacement machine is a new
  generation and needs a new lease. Every call checks all of this again.
- **Another tenant.** It cannot see the workspace or the session, so it cannot issue a lease or
  attach. A lease issued for one session does not work for another.

An attached agent can do what a terminal user can in that checkout, including reading files the
workload can read. Attach agents only to dev machines whose contents they may see.

## Managed session authority and capacity

Managed profiles and issuers come from the controller's principals file. The
consumer key needs only session read/write permissions. Issuer tokens stay in
mounted controller files; there is no stored binding expiry or pinned token
version that can end an otherwise authorized chat.

Shared placement requires the same principal, profile, owner, group and template
release. It is one trust zone: sibling processes can read each other's files and
leases. Give each session an expiring credential scoped to its chat, and use
exclusive placement when siblings must not hold one another's authority.

Every delivery mints fresh. Generation and incarnation fences, install
acknowledgements, and late-reply rejection stay with the controller. Superseding
a delivery does not erase its cleanup obligation. Without optional generation
revoke, a credential can remain valid at the resource until expiry, at most five
minutes. Close waits for removal or workspace end, plus a revoke acknowledgement
when enabled. A consumer that needs immediate cutoff also rejects a closed chat
at its resource.

The agent's turn ID is a display hint. Business authorization comes from its
credential, and turn attribution is checked against that chat's feed. Agent
memory on new compute carries canonical text and tool summaries, never raw tool
output or credential files.

See [managed sessions](managed-runtime.md), [consumer setup](managed-consumers.md)
and [runtime credentials](runtime-credentials.md). Model access and spend remain
with the consumer's gateway.

## Tenants on one controller

Several backends (for example a lab, CI and a product backend) can share one
controller and one E2B installation. Give each its own principal in the
principals file. Each principal sees only its own sessions, requests, files and
recovery state: every route looks a session up together with the calling
principal, and another principal's session answers `404`, as if it did not
exist. Shared placement never crosses principals, so two tenants never share a
VM, even with the same owner and profile names. Keep tenant authorization and
tool policy for your own users in the consuming backend.

Keep the E2B team key, owner keys, tenant keys and issuer tokens with the
controller and the backends. A guest holds only its expiring registration secret
and its session's model lease. When a session moves to new compute, the
controller starts a new generation; with `revoke: true` on the issuer it revokes
the old generation's leases at once. Replacing a tenant key (rotate, then
revoke) cuts off the old key on its next request.

`bun run example:e2e:e2b-tenants --image <Rivet image@sha256:...>` checks this on
a live E2B installation. It runs two tenants, tries every session operation
across them, scans each guest's VM data, writable paths and container
configuration for long-lived credentials, replaces a key, and loses a VM.

## Sandboxed frames inside a private preview

A top-level preview can load a document and its relative files without giving an
opaque iframe the preview cookie. The parent sends a same-origin POST to
`/.pc/frames/<scope>` with its session cookie. The scope is a single application
identifier of up to 128 letters, digits, underscores or hyphens. The response
contains a private `path` ending in a slash. Append the document path to it.
Keep these URLs out of logs. Anyone with one can read that scope until access ends.

The controller maps GET and HEAD under that path to `/.pc/frames/<scope>/` in
the application. File names can include Unicode letters, digits, spaces,
dots, underscores, tildes, @, plus signs, parentheses and hyphens. Encoded
separators and traversal are rejected. The app must validate the scope and
return a Content Security Policy with a sandbox directive on every response, including redirects. Only
redirects inside the same scope survive. Relative redirects require a
supervisor that resolves them against the requested frame path. The controller
excludes cookies, adds a sandbox without same-origin access, restricts framing to the preview and
allows credentialless requests from the opaque origin. The original grant,
workspace and stream checks still apply. Repeated requests for a scope reuse
its path. A session can hold 128 scopes, a workspace can hold 512 across all its
sessions, and a controller can hold 4096.
Sessions at their limit cannot issue new scopes. At the workspace or controller
limit, concurrent requests share a check of the grants holding those slots.
If no slot can be reclaimed, the controller returns HTTP 409 for new scopes
at that limit for one second before checking again. Local revocation
still frees slots immediately. The entire
`/.pc/frames/` prefix is reserved. Local, display and embedded views cannot
issue paths. Direct browser document navigations are denied, but a client
with the URL can still read the scoped files without a cookie.

Cold builds can delay response headers. The normal socket idle limit applies
during the initial session lookup and admission. Once the controller admits
an authenticated top-level HTTP request, the relay deadline bounds the wait
for headers, including authorization checks inside the relay. The deadline
is the earlier of five minutes and grant expiry. The controller restores
the 35-second socket idle limit before sending the body or returning an
error. This also bounds stalled readers and idle pooled connections.

The controller matches frame paths in memory. It checks the key, workspace and
grant after admission and before relaying each read. Each workspace can run
eight frame reads at once. Up to 256 additional
requests wait for at most 30 seconds. A full queue or wait timeout returns
HTTP 409. Redact the private path in ingress logs as well as application logs.
