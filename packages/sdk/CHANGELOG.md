# @pstdio/pocketcoder-sdk

## 0.12.0

### Minor Changes

- [#243](https://github.com/pufflyai/pocketcoder/pull/243) [`ac3c045`](https://github.com/pufflyai/pocketcoder/commit/ac3c0451bfc4648788559d07dae2c431f6dc345f) Thanks [@au-re](https://github.com/au-re)! - Open terminals and displays on E2B development workloads, which expire after their configured idle time.

- [#226](https://github.com/pufflyai/pocketcoder/pull/226) [`9698c35`](https://github.com/pufflyai/pocketcoder/commit/9698c3515bcc19dcb290cec644e8d39867d5059d) Thanks [@au-re](https://github.com/au-re)! - Pause idle managed E2B workspaces and resume the same sandbox when a session needs it.

- [#211](https://github.com/pufflyai/pocketcoder/pull/211) [`cdc311b`](https://github.com/pufflyai/pocketcoder/commit/cdc311b6a6c6ad9f14de566e7e93732f91be24c2) Thanks [@au-re](https://github.com/au-re)! - Let E2B CI job templates ask for their own container engine.

- [#213](https://github.com/pufflyai/pocketcoder/pull/213) [`38b09c8`](https://github.com/pufflyai/pocketcoder/commit/38b09c8bf5af99b6690267951e270536fd0dd672) Thanks [@au-re](https://github.com/au-re)! - Validate, publish, and list pinned Git workspace recipes with their resolved E2B builds.

- [#202](https://github.com/pufflyai/pocketcoder/pull/202) [`2548e2a`](https://github.com/pufflyai/pocketcoder/commit/2548e2a1de15944141a2b71f7c9dc2868aecc414) Thanks [@au-re](https://github.com/au-re)! - Template catalog items name their runtime provider and the operations it lacks. Asking a Rivet workspace for attachments, previews, terminals or displays returns `409 operation.unsupported`.

- [#208](https://github.com/pufflyai/pocketcoder/pull/208) [`e71b97a`](https://github.com/pufflyai/pocketcoder/commit/e71b97a2912a2e998564dd826c23534bb200d6c3) Thanks [@au-re](https://github.com/au-re)! - Attach a managed session's agent to a workspace on another controller, such as a Rivet Pi agent working in an E2B dev machine, through a short-lived lease that ends when it expires, is revoked, or the workspace stops or is replaced.

- [#209](https://github.com/pufflyai/pocketcoder/pull/209) [`b58fcff`](https://github.com/pufflyai/pocketcoder/commit/b58fcff87b25d6d10b771bfa8cb321dda79a79ea) Thanks [@au-re](https://github.com/au-re)! - Rivet templates can pin CLI packages by version and digest into the agent's shell, with each session's own expiring token, and follow the template's network rules. A renewed session credential no longer makes the session briefly provisioning and minted twice.

- [#222](https://github.com/pufflyai/pocketcoder/pull/222) [`676199f`](https://github.com/pufflyai/pocketcoder/commit/676199f85599010e8447eb94195efd5f17bb9251) Thanks [@au-re](https://github.com/au-re)! - Publish Rivet templates from pinned Git commits and show the resolved recipe and package versions.

- [#196](https://github.com/pufflyai/pocketcoder/pull/196) [`39d3f4c`](https://github.com/pufflyai/pocketcoder/commit/39d3f4c5fc81902882ee0a70c64582968019ddef) Thanks [@au-re](https://github.com/au-re)! - Release a managed session's compute after a profile's `idleSeconds` warm period; the next message resumes the chat on new compute.

- [#197](https://github.com/pufflyai/pocketcoder/pull/197) [`27b3761`](https://github.com/pufflyai/pocketcoder/commit/27b3761d922f78d384acf42311dbca8b4641b5a2) Thanks [@au-re](https://github.com/au-re)! - Add `POST /v1/sessions/{id}/purge` and `client.sessions.purge`, which close a managed session and delete every workspace it used, its saved files, attachments, generated files and history, with one retry-safe receipt.

- [#192](https://github.com/pufflyai/pocketcoder/pull/192) [`0b7928a`](https://github.com/pufflyai/pocketcoder/commit/0b7928ad1a919a19c27b926885276e01e754aef9) Thanks [@au-re](https://github.com/au-re)! - The session conversation reports its last usable recovery point, and a failed file restore ends its request with `restore_failed`.

- [#239](https://github.com/pufflyai/pocketcoder/pull/239) [`cdca126`](https://github.com/pufflyai/pocketcoder/commit/cdca126a73e57d5d23eae629588040867503defa) Thanks [@au-re](https://github.com/au-re)! - Support session attachments, downloadable turn results, template skills and instructions, and A2UI messages on Rivet.

- [#245](https://github.com/pufflyai/pocketcoder/pull/245) [`425ee76`](https://github.com/pufflyai/pocketcoder/commit/425ee7693e738f56f6ad02f5f1e4fde9d8d11f4d) Thanks [@au-re](https://github.com/au-re)! - Run agent and workload templates through one controller, and validate, inspect, and retire template versions from the CLI.

- [#236](https://github.com/pufflyai/pocketcoder/pull/236) [`5c96993`](https://github.com/pufflyai/pocketcoder/commit/5c969931872bd442335474e43112291d7af6a04c) Thanks [@au-re](https://github.com/au-re)! - Show workspace activity for the signed-in user and provide instance-wide activity to administrators.

- [#205](https://github.com/pufflyai/pocketcoder/pull/205) [`3203f69`](https://github.com/pufflyai/pocketcoder/commit/3203f697c7a661c13e598ee831679a7e14cab402) Thanks [@au-re](https://github.com/au-re)! - `pocketcoder.dev/v1` templates can declare a private Git `source`. A workspace created with `source` starts with that revision checked out by the supervisor, using a setup-only credential that the issuer revokes before any service starts. Works on Docker, Kubernetes and E2B; the image must declare the `source-checkout` runtime capability.

- [#193](https://github.com/pufflyai/pocketcoder/pull/193) [`8a346e8`](https://github.com/pufflyai/pocketcoder/commit/8a346e871984b5ac8d2442d4a1d81a8311b48e03) Thanks [@au-re](https://github.com/au-re)! - Workspace details include `provider_artifact`, the exact provider build a workspace started from. E2B launches record their template build.

### Patch Changes

- [#249](https://github.com/pufflyai/pocketcoder/pull/249) [`a471191`](https://github.com/pufflyai/pocketcoder/commit/a471191e475ba023ffbd348332c86328017059de) Thanks [@au-re](https://github.com/au-re)! - Let a waiting chat reuse an idle slot in a full shared workspace while other chats keep running.

- [#248](https://github.com/pufflyai/pocketcoder/pull/248) [`7480c1b`](https://github.com/pufflyai/pocketcoder/commit/7480c1b99049aa29530a4a843f6a21a83271e793) Thanks [@au-re](https://github.com/au-re)! - Let Cloud preview grants last until their ceiling, so a signed-in preview cookie can stay valid for the whole workspace lifetime.

## 0.11.1

### Patch Changes

- [#180](https://github.com/pufflyai/pocketcoder/pull/180) [`5b6db80`](https://github.com/pufflyai/pocketcoder/commit/5b6db808f80a91cc522ae0a8a83122b7a1717330) Thanks [@au-re](https://github.com/au-re)! - Keep accepted session inputs readable on later turns and replacement workspaces, preserving frozen request identity, attachment metadata and cleanup boundaries.

## 0.11.0

### Minor Changes

- [#171](https://github.com/pufflyai/pocketcoder/pull/171) [`d92ab76`](https://github.com/pufflyai/pocketcoder/commit/d92ab76858f47513f626c5322a17439a06954225) Thanks [@au-re](https://github.com/au-re)! - Run managed chats from configured profiles with fresh credentials, owner limits, portable memory, and one conversation feed.

## 0.10.0

### Minor Changes

- [#170](https://github.com/pufflyai/pocketcoder/pull/170) [`fa8d840`](https://github.com/pufflyai/pocketcoder/commit/fa8d8400ef7e390e75b9e04ba2548461b9913335) Thanks [@au-re](https://github.com/au-re)! - Accept a plain HTTP credential issuer on a `*.svc.cluster.local` host when the controller sets `POCKETCODER_CLUSTER_LOCAL_ISSUERS=true`.

- [#168](https://github.com/pufflyai/pocketcoder/pull/168) [`9b75a30`](https://github.com/pufflyai/pocketcoder/commit/9b75a30a7afbab571a4bbc52ec3f773682e51732) Thanks [@au-re](https://github.com/au-re)! - Run credentialed sessions of one profile in one workspace when the profile sets `credentialPlacement: "shared"`, with leases issued, renewed and revoked per session.

## 0.9.0

### Minor Changes

- [#161](https://github.com/pufflyai/pocketcoder/pull/161) [`3939585`](https://github.com/pufflyai/pocketcoder/commit/39395856b26df0eb577eba1d610de01be857b975) Thanks [@au-re](https://github.com/au-re)! - Retain per-turn results and session files, queue logical requests, and enforce managed workspace and process capacity.

- [#162](https://github.com/pufflyai/pocketcoder/pull/162) [`b8e377e`](https://github.com/pufflyai/pocketcoder/commit/b8e377e68d6bdfcf84898371ff33b3049b54e9aa) Thanks [@au-re](https://github.com/au-re)! - Manage sessions, requests, files, history, events, capacity budgets and session previews from the SDK (`client.sessions`, `client.requests`, `client.files`, `client.authority`) and the CLI (`pcd sessions`, `pcd budgets`).

- [#162](https://github.com/pufflyai/pocketcoder/pull/162) [`b8e377e`](https://github.com/pufflyai/pocketcoder/commit/b8e377e68d6bdfcf84898371ff33b3049b54e9aa) Thanks [@au-re](https://github.com/au-re)! - Cancel and close managed sessions, replay their history and events, and replace lost compute automatically.

- [#160](https://github.com/pufflyai/pocketcoder/pull/160) [`7515826`](https://github.com/pufflyai/pocketcoder/commit/751582601404243dc2409dc73d1db453326682da) Thanks [@au-re](https://github.com/au-re)! - Add durable managed sessions, immutable execution authority, conditional budget policies, atomic invocation reservations and trusted usage settlement.

- [#165](https://github.com/pufflyai/pocketcoder/pull/165) [`3f9ad71`](https://github.com/pufflyai/pocketcoder/commit/3f9ad7131bd3df5cdd2bbca1d04337b4e597b138) Thanks [@au-re](https://github.com/au-re)! - Replace AgentAPI with native structured session producers and typed workspace requests, live messages, tools, and retained history.

- [#160](https://github.com/pufflyai/pocketcoder/pull/160) [`7515826`](https://github.com/pufflyai/pocketcoder/commit/751582601404243dc2409dc73d1db453326682da) Thanks [@au-re](https://github.com/au-re)! - Add finite job exports, workspace service lifetime controls, durable preview grants, versioned managed runtime contracts, and file-aware Prompt Studio sessions.

- [#162](https://github.com/pufflyai/pocketcoder/pull/162) [`b8e377e`](https://github.com/pufflyai/pocketcoder/commit/b8e377e68d6bdfcf84898371ff33b3049b54e9aa) Thanks [@au-re](https://github.com/au-re)! - Remove model usage management: execution profiles no longer take `allowedModels`, budget policies only limit physical capacity, and token reservations and settlement are gone. The model gateway (agentgateway in reference deployments) owns model access and spend.

### Patch Changes

- [#160](https://github.com/pufflyai/pocketcoder/pull/160) [`7515826`](https://github.com/pufflyai/pocketcoder/commit/751582601404243dc2409dc73d1db453326682da) Thanks [@au-re](https://github.com/au-re)! - Enforce managed scope policy authority, session transitions, and durable storage cleanup, and align provisioning contracts.

## 0.8.0

### Minor Changes

- [#147](https://github.com/pufflyai/pocketcoder/pull/147) [`28398dc`](https://github.com/pufflyai/pocketcoder/commit/28398dc4b6fce647c11536b9b5c8f1f68fa9ec2a) Thanks [@au-re](https://github.com/au-re)! - Restore, recreate and resume accept `template_version` to move a preserved workspace onto another compatible version of its template, such as a newer image or new resource limits. Adds `pcd workspaces resume` and `--template-version`.

## 0.7.0

### Minor Changes

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Add principal administration over HTTP and bounded owner and recovery key issuance.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Store each conversation as JSON records written at turn boundaries, with several conversations per workspace: `client.conversations.listConversations`, `read`, `delete` and `live`, and `pcd workspaces conversations`.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Stage inputs in bounded controller storage with digest verification and opaque immutable references.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Start a private local controller, issue finite owner keys, and publish immutable templates over HTTP.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Expose the declared agent type and optional model on template and workspace resources.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Rotate machine keys with an overlapping successor and list keys that expire soon (`pcd keys rotate`, `pcd keys expiring`, `client.keys.rotate`, `client.keys.expiring`).

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Start private-image workspaces using encrypted controller-only registry references.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Interrupt the agent's current turn without ending the workspace, and stop the remote turn when Pi aborts a reply.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Run agents with renewable workspace credentials and revoke their authority during cleanup.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Open template-declared workspace webapps with authenticated browser previews and loopback forwarding.

### Patch Changes

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Expose queued admission reasons and ship reliable repeated replies with explicit turn completion support.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Open isolated HTTPS previews and displays with explicit parent-bound embedding and a cookie fallback.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Fetch private workspace source with a bounded setup lease that is revoked before agent startup.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Add canonical workload contracts, capability admission checks, and offline template tooling.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Preserve supplied conversation identities and reconcile accepted requests across workspace generations.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Persist execution intent and reconcile dispatch with operation-scoped cancellation.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Retain explicit conversation, activity, and terminal facts through v2 identified turns without inferring a final answer from agent status.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Open trusted workspace desktop viewers with server-enforced view and control permissions.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Fence purged accounts permanently and retry verified removal of their private data.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Add private off-node account backup and recovery commands and the pending journal error contract.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Recognize the `maintenance.active`, `maintenance.timeout` and `backup.failed` error codes.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Watch and control Chromium workspaces through trusted display sessions.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Publish qualified service workloads and deliver immutable files through durable conversation executions.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Add waiting supervisor control and durable finite process outcomes bound to container identity.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Capture private workspace screenshots with quota, authorized downloads, retention and purge.

## 0.6.1

### Patch Changes

- [#116](https://github.com/pufflyai/pocketcoder/pull/116) [`2d0a29a`](https://github.com/pufflyai/pocketcoder/commit/2d0a29a09df9e367bda96efbd356aaec15a1d987) Thanks [@au-re](https://github.com/au-re)! - Preserve supplied conversation identities and reconcile accepted requests across workspace generations.

- [#117](https://github.com/pufflyai/pocketcoder/pull/117) [`3f8e03d`](https://github.com/pufflyai/pocketcoder/commit/3f8e03dca7f8e7dfde5f81607663d94778228bd7) Thanks [@au-re](https://github.com/au-re)! - Retain explicit conversation, activity, and terminal facts through v2 identified turns without inferring a final answer from agent status.

## 0.6.0

### Minor Changes

- [#54](https://github.com/pufflyai/pocketcoder/pull/54) [`b683aef`](https://github.com/pufflyai/pocketcoder/commit/b683aef78eb471da4ac271895c74b7935c6e82ce) Thanks [@au-re](https://github.com/au-re)! - Add verifiable workspace purge and scoped principal-key cleanup, with unresolved ownership and termination fences and provider input removal.

## 0.5.0

### Minor Changes

- [#40](https://github.com/pufflyai/pocketcoder/pull/40) [`3c779c2`](https://github.com/pufflyai/pocketcoder/commit/3c779c2d40e6b756d4501069f3fa8d3002b84e9b) Thanks [@au-re](https://github.com/au-re)! - Wait for the agent to be ready for input before sending a user message, so a workspace that is ready but still starting no longer fails with an opaque 500.

## 0.4.0

### Minor Changes

- [#27](https://github.com/pufflyai/pocketcoder/pull/27) [`0d450c0`](https://github.com/pufflyai/pocketcoder/commit/0d450c0e66eb7417d460196b46690d15d3d879b6) Thanks [@au-re](https://github.com/au-re)! - Add reusable user-turn workspace resume and the typed embedded Pi adapter.

## 0.3.1

### Patch Changes

- [#25](https://github.com/pufflyai/pocketcoder/pull/25) [`537d96b`](https://github.com/pufflyai/pocketcoder/commit/537d96b9439a29e6903892f1538972424c8c99e2) Thanks [@au-re](https://github.com/au-re)! - Republish all public packages through trusted publishing with provenance.

## 0.3.0

### Minor Changes

- [#21](https://github.com/pufflyai/pocketcoder/pull/21) [`8ea16d7`](https://github.com/pufflyai/pocketcoder/commit/8ea16d767f18a5fa9c1a752222b08f91b450113d) Thanks [@au-re](https://github.com/au-re)! - Add restore launch input, deterministic template rendering, configurable PTY width, and the public Node SDK.
