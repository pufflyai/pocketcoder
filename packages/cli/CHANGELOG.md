# @pstdio/pocketcoder-cli

## 0.16.0

### Minor Changes

- [#203](https://github.com/pufflyai/pocketcoder/pull/203) [`b3fb7b2`](https://github.com/pufflyai/pocketcoder/commit/b3fb7b2f1a4789dd219113275d321db9aefd415f) Thanks [@au-re](https://github.com/au-re)! - Run finite process templates, such as CI jobs, on E2B. The controller copies each job's output folders out of its VM before removing it, so exit codes and artifacts stay available after teardown. Set `POCKETCODER_STORAGE_BACKEND=filesystem` on an E2B controller to keep them.

- [#243](https://github.com/pufflyai/pocketcoder/pull/243) [`ac3c045`](https://github.com/pufflyai/pocketcoder/commit/ac3c0451bfc4648788559d07dae2c431f6dc345f) Thanks [@au-re](https://github.com/au-re)! - Open terminals and displays on E2B development workloads, which expire after their configured idle time.

- [#226](https://github.com/pufflyai/pocketcoder/pull/226) [`9698c35`](https://github.com/pufflyai/pocketcoder/commit/9698c3515bcc19dcb290cec644e8d39867d5059d) Thanks [@au-re](https://github.com/au-re)! - Pause idle managed E2B workspaces and resume the same sandbox when a session needs it.

- [#211](https://github.com/pufflyai/pocketcoder/pull/211) [`cdc311b`](https://github.com/pufflyai/pocketcoder/commit/cdc311b6a6c6ad9f14de566e7e93732f91be24c2) Thanks [@au-re](https://github.com/au-re)! - Let E2B CI job templates ask for their own container engine.

- [#187](https://github.com/pufflyai/pocketcoder/pull/187) [`f83dc00`](https://github.com/pufflyai/pocketcoder/commit/f83dc00ef70895d0fef3262b10c13c4055272573) Thanks [@au-re](https://github.com/au-re)! - Run service workspaces on a private self-hosted E2B installation, with Rivet Sandbox Agent sessions and prebuilt VM templates.

- [#232](https://github.com/pufflyai/pocketcoder/pull/232) [`6732e90`](https://github.com/pufflyai/pocketcoder/commit/6732e90d6cae24dfc6ce7416841ec30ae42ddb7b) Thanks [@au-re](https://github.com/au-re)! - Sign in to a gateway through the browser and renew workspace access from a saved device session.

- [#213](https://github.com/pufflyai/pocketcoder/pull/213) [`38b09c8`](https://github.com/pufflyai/pocketcoder/commit/38b09c8bf5af99b6690267951e270536fd0dd672) Thanks [@au-re](https://github.com/au-re)! - Validate, publish, and list pinned Git workspace recipes with their resolved E2B builds.

- [#202](https://github.com/pufflyai/pocketcoder/pull/202) [`2548e2a`](https://github.com/pufflyai/pocketcoder/commit/2548e2a1de15944141a2b71f7c9dc2868aecc414) Thanks [@au-re](https://github.com/au-re)! - Template catalog items name their runtime provider and the operations it lacks. Asking a Rivet workspace for attachments, previews, terminals or displays returns `409 operation.unsupported`.

- [#208](https://github.com/pufflyai/pocketcoder/pull/208) [`e71b97a`](https://github.com/pufflyai/pocketcoder/commit/e71b97a2912a2e998564dd826c23534bb200d6c3) Thanks [@au-re](https://github.com/au-re)! - Attach a managed session's agent to a workspace on another controller, such as a Rivet Pi agent working in an E2B dev machine, through a short-lived lease that ends when it expires, is revoked, or the workspace stops or is replaced.

- [#209](https://github.com/pufflyai/pocketcoder/pull/209) [`b58fcff`](https://github.com/pufflyai/pocketcoder/commit/b58fcff87b25d6d10b771bfa8cb321dda79a79ea) Thanks [@au-re](https://github.com/au-re)! - Rivet templates can pin CLI packages by version and digest into the agent's shell, with each session's own expiring token, and follow the template's network rules. A renewed session credential no longer makes the session briefly provisioning and minted twice.

- [#202](https://github.com/pufflyai/pocketcoder/pull/202) [`2548e2a`](https://github.com/pufflyai/pocketcoder/commit/2548e2a1de15944141a2b71f7c9dc2868aecc414) Thanks [@au-re](https://github.com/au-re)! - Run service workspaces as actors on a self-hosted Rivet Engine with `POCKETCODER_DRIVER=rivet`.

- [#222](https://github.com/pufflyai/pocketcoder/pull/222) [`676199f`](https://github.com/pufflyai/pocketcoder/commit/676199f85599010e8447eb94195efd5f17bb9251) Thanks [@au-re](https://github.com/au-re)! - Publish Rivet templates from pinned Git commits and show the resolved recipe and package versions.

- [#202](https://github.com/pufflyai/pocketcoder/pull/202) [`2548e2a`](https://github.com/pufflyai/pocketcoder/commit/2548e2a1de15944141a2b71f7c9dc2868aecc414) Thanks [@au-re](https://github.com/au-re)! - Rivet workspaces accept templates with credential slots: model leases go into the workspace's sandbox and are removed when the session ends.

- [#189](https://github.com/pufflyai/pocketcoder/pull/189) [`c79d1e4`](https://github.com/pufflyai/pocketcoder/commit/c79d1e42565ff324fdde6e4bc2aaabd18f8228f4) Thanks [@au-re](https://github.com/au-re)! - Rivet sessions can publish generated files, so managed sessions on self-hosted E2B return downloadable results.

- [#207](https://github.com/pufflyai/pocketcoder/pull/207) [`3c35867`](https://github.com/pufflyai/pocketcoder/commit/3c358670a06cb6d2b36ec767180810539bbce1fe) Thanks [@au-re](https://github.com/au-re)! - Rivet workspaces save each completed turn's files and restore them on a new actor after worker loss, idle release or purge of a sibling. The controller now drops a control connection that sends nothing for 45 seconds, so a frozen worker's workspace is replaced.

- [#250](https://github.com/pufflyai/pocketcoder/pull/250) [`688a9db`](https://github.com/pufflyai/pocketcoder/commit/688a9dba89fe88eba4f1ee3bc3147e0a090fd1b8) Thanks [@au-re](https://github.com/au-re)! - Let private web previews load sandboxed frames and their relative files with read-only, scoped access.

- [#196](https://github.com/pufflyai/pocketcoder/pull/196) [`39d3f4c`](https://github.com/pufflyai/pocketcoder/commit/39d3f4c5fc81902882ee0a70c64582968019ddef) Thanks [@au-re](https://github.com/au-re)! - Release a managed session's compute after a profile's `idleSeconds` warm period; the next message resumes the chat on new compute.

- [#197](https://github.com/pufflyai/pocketcoder/pull/197) [`27b3761`](https://github.com/pufflyai/pocketcoder/commit/27b3761d922f78d384acf42311dbca8b4641b5a2) Thanks [@au-re](https://github.com/au-re)! - Add `POST /v1/sessions/{id}/purge` and `client.sessions.purge`, which close a managed session and delete every workspace it used, its saved files, attachments, generated files and history, with one retry-safe receipt.

- [#191](https://github.com/pufflyai/pocketcoder/pull/191) [`c20f43c`](https://github.com/pufflyai/pocketcoder/commit/c20f43c9ca3dc3b5fbff556bffea627f2488ec99) Thanks [@au-re](https://github.com/au-re)! - Managed sessions save their working directory after each completed turn and restore it on new compute.

- [#192](https://github.com/pufflyai/pocketcoder/pull/192) [`0b7928a`](https://github.com/pufflyai/pocketcoder/commit/0b7928ad1a919a19c27b926885276e01e754aef9) Thanks [@au-re](https://github.com/au-re)! - The session conversation reports its last usable recovery point, and a failed file restore ends its request with `restore_failed`.

- [#239](https://github.com/pufflyai/pocketcoder/pull/239) [`cdca126`](https://github.com/pufflyai/pocketcoder/commit/cdca126a73e57d5d23eae629588040867503defa) Thanks [@au-re](https://github.com/au-re)! - Support session attachments, downloadable turn results, template skills and instructions, and A2UI messages on Rivet.

- [#245](https://github.com/pufflyai/pocketcoder/pull/245) [`425ee76`](https://github.com/pufflyai/pocketcoder/commit/425ee7693e738f56f6ad02f5f1e4fde9d8d11f4d) Thanks [@au-re](https://github.com/au-re)! - Run agent and workload templates through one controller, and validate, inspect, and retire template versions from the CLI.

- [#236](https://github.com/pufflyai/pocketcoder/pull/236) [`5c96993`](https://github.com/pufflyai/pocketcoder/commit/5c969931872bd442335474e43112291d7af6a04c) Thanks [@au-re](https://github.com/au-re)! - Show workspace activity for the signed-in user and provide instance-wide activity to administrators.

- [#205](https://github.com/pufflyai/pocketcoder/pull/205) [`3203f69`](https://github.com/pufflyai/pocketcoder/commit/3203f697c7a661c13e598ee831679a7e14cab402) Thanks [@au-re](https://github.com/au-re)! - `pocketcoder.dev/v1` templates can declare a private Git `source`. A workspace created with `source` starts with that revision checked out by the supervisor, using a setup-only credential that the issuer revokes before any service starts. Works on Docker, Kubernetes and E2B; the image must declare the `source-checkout` runtime capability.

- [#193](https://github.com/pufflyai/pocketcoder/pull/193) [`8a346e8`](https://github.com/pufflyai/pocketcoder/commit/8a346e871984b5ac8d2442d4a1d81a8311b48e03) Thanks [@au-re](https://github.com/au-re)! - Workspace details include `provider_artifact`, the exact provider build a workspace started from. E2B launches record their template build.

### Patch Changes

- [#205](https://github.com/pufflyai/pocketcoder/pull/205) [`3203f69`](https://github.com/pufflyai/pocketcoder/commit/3203f697c7a661c13e598ee831679a7e14cab402) Thanks [@au-re](https://github.com/au-re)! - A local Docker controller that does not run as root can delete workspace storage that the workload user wrote, such as a source checkout. Before, such a workspace stayed `terminating`.

- [#228](https://github.com/pufflyai/pocketcoder/pull/228) [`3108249`](https://github.com/pufflyai/pocketcoder/commit/31082497478b57af52eaab97ce11e21f9dd551a1) Thanks [@au-re](https://github.com/au-re)! - Reduce repeated database reads when recovering managed sessions and dispatching their requests. Keep managed sessions ready while their credentials renew and read only the session that owns each credential.

- [#203](https://github.com/pufflyai/pocketcoder/pull/203) [`b3fb7b2`](https://github.com/pufflyai/pocketcoder/commit/b3fb7b2f1a4789dd219113275d321db9aefd415f) Thanks [@au-re](https://github.com/au-re)! - A finite process that runs longer than one scheduler tick keeps its exit code and outputs instead of settling as `unknown`.

- [#249](https://github.com/pufflyai/pocketcoder/pull/249) [`a471191`](https://github.com/pufflyai/pocketcoder/commit/a471191e475ba023ffbd348332c86328017059de) Thanks [@au-re](https://github.com/au-re)! - Let a waiting chat reuse an idle slot in a full shared workspace while other chats keep running.

- [#247](https://github.com/pufflyai/pocketcoder/pull/247) [`d7e45d0`](https://github.com/pufflyai/pocketcoder/commit/d7e45d07b7891331832efb897f10e2e0097e0806) Thanks [@au-re](https://github.com/au-re)! - Preserve workspace cleanup when a GKE worker has been deleted and the operator provides its deletion receipt.

- [#248](https://github.com/pufflyai/pocketcoder/pull/248) [`7480c1b`](https://github.com/pufflyai/pocketcoder/commit/7480c1b99049aa29530a4a843f6a21a83271e793) Thanks [@au-re](https://github.com/au-re)! - Let Cloud preview grants last until their ceiling, so a signed-in preview cookie can stay valid for the whole workspace lifetime.

- [#215](https://github.com/pufflyai/pocketcoder/pull/215) [`df18afc`](https://github.com/pufflyai/pocketcoder/commit/df18afc2aae5826c629199303926b08e7ae27797) Thanks [@au-re](https://github.com/au-re)! - Keep screencast frames at the configured pace during delivery.

- [#190](https://github.com/pufflyai/pocketcoder/pull/190) [`903ce13`](https://github.com/pufflyai/pocketcoder/commit/903ce1341703fa9fad99642c89bb130491ce24db) Thanks [@au-re](https://github.com/au-re)! - Managed sessions keep their context when an agent restarts on the same compute: each request now carries the completed history, and interrupted, canceled or failed turns are no longer replayed as model context.

- [#247](https://github.com/pufflyai/pocketcoder/pull/247) [`d7e45d0`](https://github.com/pufflyai/pocketcoder/commit/d7e45d07b7891331832efb897f10e2e0097e0806) Thanks [@au-re](https://github.com/au-re)! - Keep final process exits when a workspace disconnects and verify deleted GKE workers with optional zonal operation lookup.

## 0.15.5

### Patch Changes

- [#186](https://github.com/pufflyai/pocketcoder/pull/186) [`864f240`](https://github.com/pufflyai/pocketcoder/commit/864f240efd3de1e82b896847cf475cae60e10d58) Thanks [@jenshorn](https://github.com/jenshorn)! - Use Kubernetes scheduling for image probes that need the same node as the workspace.

- [#183](https://github.com/pufflyai/pocketcoder/pull/183) [`61078b7`](https://github.com/pufflyai/pocketcoder/commit/61078b70d8cd0a72035728cb1ad31e312898a26f) Thanks [@au-re](https://github.com/au-re)! - Finalize completed execution receipts while other workspaces are starting.

## 0.15.4

### Patch Changes

- [#180](https://github.com/pufflyai/pocketcoder/pull/180) [`5b6db80`](https://github.com/pufflyai/pocketcoder/commit/5b6db808f80a91cc522ae0a8a83122b7a1717330) Thanks [@au-re](https://github.com/au-re)! - Keep accepted session inputs readable on later turns and replacement workspaces, preserving frozen request identity, attachment metadata and cleanup boundaries.

## 0.15.3

### Patch Changes

- [#178](https://github.com/pufflyai/pocketcoder/pull/178) [`99bdf13`](https://github.com/pufflyai/pocketcoder/commit/99bdf13d19ef364217779a4a64b919e910da92d0) Thanks [@au-re](https://github.com/au-re)! - Report released workspace placements as failed so chats can resume on fresh compute.

## 0.15.2

### Patch Changes

- [#176](https://github.com/pufflyai/pocketcoder/pull/176) [`753bc58`](https://github.com/pufflyai/pocketcoder/commit/753bc58f91afea5b8d6dde84cc83adacf11d96f1) Thanks [@au-re](https://github.com/au-re)! - Keep older saved templates and workspace snapshots readable when they have no native harness, so upgrading a controller does not stop startup. New template publication still requires a supported runtime.

- [#175](https://github.com/pufflyai/pocketcoder/pull/175) [`8b1cd60`](https://github.com/pufflyai/pocketcoder/commit/8b1cd60babf6422e93df6dbe2834fbf4c7889307) Thanks [@au-re](https://github.com/au-re)! - Publish selected files from native agent sessions and download their retained bytes through authenticated session APIs.

## 0.15.1

### Patch Changes

- [#173](https://github.com/pufflyai/pocketcoder/pull/173) [`5e236d7`](https://github.com/pufflyai/pocketcoder/commit/5e236d73f52421becd669bb41a404755c1a9f1e5) Thanks [@au-re](https://github.com/au-re)! - Let managed chats read their session-owned uploads on Kubernetes.

## 0.15.0

### Minor Changes

- [#171](https://github.com/pufflyai/pocketcoder/pull/171) [`d92ab76`](https://github.com/pufflyai/pocketcoder/commit/d92ab76858f47513f626c5322a17439a06954225) Thanks [@au-re](https://github.com/au-re)! - Run managed chats from configured profiles with fresh credentials, owner limits, portable memory, and one conversation feed.

## 0.14.0

### Minor Changes

- [#170](https://github.com/pufflyai/pocketcoder/pull/170) [`fa8d840`](https://github.com/pufflyai/pocketcoder/commit/fa8d8400ef7e390e75b9e04ba2548461b9913335) Thanks [@au-re](https://github.com/au-re)! - Accept a plain HTTP credential issuer on a `*.svc.cluster.local` host when the controller sets `POCKETCODER_CLUSTER_LOCAL_ISSUERS=true`.

- [#168](https://github.com/pufflyai/pocketcoder/pull/168) [`9b75a30`](https://github.com/pufflyai/pocketcoder/commit/9b75a30a7afbab571a4bbc52ec3f773682e51732) Thanks [@au-re](https://github.com/au-re)! - Run credentialed sessions of one profile in one workspace when the profile sets `credentialPlacement: "shared"`, with leases issued, renewed and revoked per session.

## 0.13.0

### Minor Changes

- [#161](https://github.com/pufflyai/pocketcoder/pull/161) [`3939585`](https://github.com/pufflyai/pocketcoder/commit/39395856b26df0eb577eba1d610de01be857b975) Thanks [@au-re](https://github.com/au-re)! - Retain per-turn results and session files, queue logical requests, and enforce managed workspace and process capacity.

- [#162](https://github.com/pufflyai/pocketcoder/pull/162) [`b8e377e`](https://github.com/pufflyai/pocketcoder/commit/b8e377e68d6bdfcf84898371ff33b3049b54e9aa) Thanks [@au-re](https://github.com/au-re)! - Manage sessions, requests, files, history, events, capacity budgets and session previews from the SDK (`client.sessions`, `client.requests`, `client.files`, `client.authority`) and the CLI (`pcd sessions`, `pcd budgets`).

- [#162](https://github.com/pufflyai/pocketcoder/pull/162) [`b8e377e`](https://github.com/pufflyai/pocketcoder/commit/b8e377e68d6bdfcf84898371ff33b3049b54e9aa) Thanks [@au-re](https://github.com/au-re)! - Cancel and close managed sessions, replay their history and events, and replace lost compute automatically.

- [#160](https://github.com/pufflyai/pocketcoder/pull/160) [`7515826`](https://github.com/pufflyai/pocketcoder/commit/751582601404243dc2409dc73d1db453326682da) Thanks [@au-re](https://github.com/au-re)! - Add durable managed sessions, immutable execution authority, conditional budget policies, atomic invocation reservations and trusted usage settlement.

- [#165](https://github.com/pufflyai/pocketcoder/pull/165) [`3f9ad71`](https://github.com/pufflyai/pocketcoder/commit/3f9ad7131bd3df5cdd2bbca1d04337b4e597b138) Thanks [@au-re](https://github.com/au-re)! - Replace AgentAPI with native structured session producers and typed workspace requests, live messages, tools, and retained history.

- [#160](https://github.com/pufflyai/pocketcoder/pull/160) [`7515826`](https://github.com/pufflyai/pocketcoder/commit/751582601404243dc2409dc73d1db453326682da) Thanks [@au-re](https://github.com/au-re)! - Add finite job exports, workspace service lifetime controls, durable preview grants, versioned managed runtime contracts, and file-aware Prompt Studio sessions.

- [#162](https://github.com/pufflyai/pocketcoder/pull/162) [`b8e377e`](https://github.com/pufflyai/pocketcoder/commit/b8e377e68d6bdfcf84898371ff33b3049b54e9aa) Thanks [@au-re](https://github.com/au-re)! - Remove model usage management: execution profiles no longer take `allowedModels`, budget policies only limit physical capacity, and token reservations and settlement are gone. The model gateway (agentgateway in reference deployments) owns model access and spend.

### Patch Changes

- [#160](https://github.com/pufflyai/pocketcoder/pull/160) [`7515826`](https://github.com/pufflyai/pocketcoder/commit/751582601404243dc2409dc73d1db453326682da) Thanks [@au-re](https://github.com/au-re)! - Keep unsent model reservations releasable and return safe not-found errors for invalid export object IDs.

- [#165](https://github.com/pufflyai/pocketcoder/pull/165) [`3f9ad71`](https://github.com/pufflyai/pocketcoder/commit/3f9ad7131bd3df5cdd2bbca1d04337b4e597b138) Thanks [@au-re](https://github.com/au-re)! - Report managed server status and terminal failures clearly, and keep a started server on the environment its caller resolved.

- [#160](https://github.com/pufflyai/pocketcoder/pull/160) [`7515826`](https://github.com/pufflyai/pocketcoder/commit/751582601404243dc2409dc73d1db453326682da) Thanks [@au-re](https://github.com/au-re)! - Enforce managed scope policy authority, session transitions, and durable storage cleanup, and align provisioning contracts.

- [#162](https://github.com/pufflyai/pocketcoder/pull/162) [`b8e377e`](https://github.com/pufflyai/pocketcoder/commit/b8e377e68d6bdfcf84898371ff33b3049b54e9aa) Thanks [@au-re](https://github.com/au-re)! - Load the controller runtime only when starting a server so API commands start faster.

- [#160](https://github.com/pufflyai/pocketcoder/pull/160) [`7515826`](https://github.com/pufflyai/pocketcoder/commit/751582601404243dc2409dc73d1db453326682da) Thanks [@au-re](https://github.com/au-re)! - Fix waiting runtime protocol admission, writable service control storage, preview stream cleanup, and initial workspace lifetime limits.

- [#157](https://github.com/pufflyai/pocketcoder/pull/157) [`78a6661`](https://github.com/pufflyai/pocketcoder/commit/78a6661b0260f2de50219cfe7e6d4ae93ed4a521) Thanks [@au-re](https://github.com/au-re)! - Compile the controller to bytecode with Bun 1.4.4 under the 150 MB limit and preserve trusted ingress validation.

## 0.12.0

### Minor Changes

- [#153](https://github.com/pufflyai/pocketcoder/pull/153) [`b24568a`](https://github.com/pufflyai/pocketcoder/commit/b24568a8a34975c910d5aec67984ab0ada6e7a98) Thanks [@au-re](https://github.com/au-re)! - Add the `parallel-conversations` workload capability: an adapter that advertises it with `request-lookup` and `deduplicated-accept` runs requests from different conversations of one workspace in parallel, each conversation still one request at a time. Cancellations from several conversations no longer compete for a single relay slot, and a request waiting for input projection capacity is retried without failing readiness.

### Patch Changes

- [#154](https://github.com/pufflyai/pocketcoder/pull/154) [`785e374`](https://github.com/pufflyai/pocketcoder/commit/785e374ee22ed6c06518d0d3283047bd4ecc9a65) Thanks [@au-re](https://github.com/au-re)! - Launches that fail before reaching the provider now fail promptly with their cause instead of waiting for registration to expire, and launches an earlier controller left terminating settle once no provider object exists. Cleanup that cannot yet prove what exists backs off instead of retrying every scheduler tick. A producer's 4xx refusal of an execution settles that execution as refused instead of being retried forever, other dispatch failures back off, and one execution's failures no longer fail `/readyz`. `/readyz` reports a `shared-storage` check for Kubernetes shared input storage, with a reason when it fails, and shared storage errors name their cause.

## 0.11.0

### Minor Changes

- [#151](https://github.com/pufflyai/pocketcoder/pull/151) [`433ab7c`](https://github.com/pufflyai/pocketcoder/commit/433ab7c671faaa52f1bb112d15131c430b0376d4) Thanks [@au-re](https://github.com/au-re)! - Fail Kubernetes launches the cluster refuses as `launch_refused`, and let `resume` heal them: a never-started workspace resumes its source checkpoint, and a refused or retired version moves to the newest compatible one.

### Patch Changes

- [#150](https://github.com/pufflyai/pocketcoder/pull/150) [`0eea88a`](https://github.com/pufflyai/pocketcoder/commit/0eea88ab17edb860323704c8b044c51bf2cf3fbe) Thanks [@au-re](https://github.com/au-re)! - Keep the controller ready while the launch policy hook cannot yet prove one stopped workspace's termination; that workspace stays reserved and retried.

## 0.10.0

### Minor Changes

- [#147](https://github.com/pufflyai/pocketcoder/pull/147) [`28398dc`](https://github.com/pufflyai/pocketcoder/commit/28398dc4b6fce647c11536b9b5c8f1f68fa9ec2a) Thanks [@au-re](https://github.com/au-re)! - Restore, recreate and resume accept `template_version` to move a preserved workspace onto another compatible version of its template, such as a newer image or new resource limits. Adds `pcd workspaces resume` and `--template-version`.

### Patch Changes

- [#148](https://github.com/pufflyai/pocketcoder/pull/148) [`c7906a9`](https://github.com/pufflyai/pocketcoder/commit/c7906a98a62916855d5c2fc82a6577d62277aac9) Thanks [@au-re](https://github.com/au-re)! - Deliver uploaded files to service workloads on Kubernetes through a shared claim, which can also serve inputs alone next to controller-archive storage.

## 0.9.2

### Patch Changes

- [#144](https://github.com/pufflyai/pocketcoder/pull/144) [`3785013`](https://github.com/pufflyai/pocketcoder/commit/37850132aa4313637cd3e7e810db7121f6ab5b2e) Thanks [@au-re](https://github.com/au-re)! - Recover legacy Kubernetes Job identities at controller startup instead of blocking `pcd db migrate`, and keep termination proof for Jobs already being deleted. Removes `pcd db bind-kubernetes-job`.

## 0.9.1

### Patch Changes

- [#142](https://github.com/pufflyai/pocketcoder/pull/142) [`108c852`](https://github.com/pufflyai/pocketcoder/commit/108c8529e720041a82b632c3a37bc154bcc13d39) Thanks [@au-re](https://github.com/au-re)! - Check legacy Kubernetes Job identities before upgrading and let operators bind verified original UIDs for normal cleanup.

## 0.9.0

### Minor Changes

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Add principal administration over HTTP and bounded owner and recovery key issuance.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Build a standalone pocketcoder executable with compressed database assets and port 8090 by default.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Use embedded PGlite with automatic migrations and a locked data folder instead of external PostgreSQL.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Add `backup create` and `backup verify` for consistent, private controller backups.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Store each conversation as JSON records written at turn boundaries, with several conversations per workspace: `client.conversations.listConversations`, `read`, `delete` and `live`, and `pcd workspaces conversations`.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Drop Intel Mac support: the CLI no longer ships a `darwin-x64` executable.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Stage inputs in bounded controller storage with digest verification and opaque immutable references.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Start a private local controller, issue finite owner keys, and publish immutable templates over HTTP.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Expose the declared agent type and optional model on template and workspace resources.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Rotate machine keys with an overlapping successor and list keys that expire soon (`pcd keys rotate`, `pcd keys expiring`, `client.keys.rotate`, `client.keys.expiring`).

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Release this integration line as PocketCoder 0.9.0 instead of 1.0.0. Keep the documented breaking configuration and platform changes in the release notes.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Run the controller on PostgreSQL when `POCKETCODER_DATABASE_URL` is set, with `pcd db migrate` and `pcd db status`; PGlite stays the local default.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Bootstrap principals, their keys and the admission map from a principal file (`POCKETCODER_PRINCIPALS_FILE`), with `pcd principals plan` and `pcd principals admission-map`.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Templates can declare private `persistence.artifacts` that the control plane reads from a preserved workspace's latest checkpoint with `GET /v1/workspaces/{id}/artifacts/{name}`.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Start private-image workspaces using encrypted controller-only registry references.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Interrupt the agent's current turn without ending the workspace, and stop the remote turn when Pi aborts a reply.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Remove the memory store option so every controller uses embedded PGlite.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Restore Kubernetes workspaces through private checkpoint transfers and bounded emptyDir storage.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Run agents with renewable workspace credentials and revoke their authority during cleanup.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Add `backup restore` and `recovery complete`, with a deletion journal that keeps restores from reviving deleted data.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Open template-declared workspace webapps with authenticated browser previews and loopback forwarding.

### Patch Changes

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Expose queued admission reasons and ship reliable repeated replies with explicit turn completion support.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Reuse native query plans and commit warm workspace leases once to reduce admission latency.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Batch backup archive writes to keep recovery within its existing time budget.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Open isolated HTTPS previews and displays with explicit parent-bound embedding and a cookie fallback.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Fetch private workspace source with a bounded setup lease that is revoked before agent startup.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Add qualified Kubernetes shared input projections and retained output allocations.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Reject empty recovery bootstrap scopes and recheck HTTP key revocation authority atomically.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Add canonical workload contracts, capability admission checks, and offline template tooling.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Add durable managed account suspension and safe resume with fenced workspace authority.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Preserve supplied conversation identities and reconcile accepted requests across workspace generations.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Persist execution intent and reconcile dispatch with operation-scoped cancellation.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Retain explicit conversation, activity, and terminal facts through v2 identified turns without inferring a final answer from agent status.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Reduce repeated checkpoint index searches and native path resolution during deep restore verification and cleanup.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Open trusted workspace desktop viewers with server-enforced view and control permissions.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Expose private content-free controller health for managed account alerts.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Expose private warm runtime claims for managed account usage estimates.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Keep manager data separate from core data and keep generated database files private.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Fence purged accounts permanently and retry verified removal of their private data.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Add private off-node account backup and recovery commands and the pending journal error contract.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Purge now cancels active checkpoint uploads and restore downloads instead of waiting for their deadline, and keeps bytes charged until their files are removed.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Allow verified backups of suspended accounts and private upgrade validation.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Watch and control Chromium workspaces through trusted display sessions.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Run the installed CLI through native executables without Bun and keep startup within its readiness budget.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Start new embedded databases without crash recovery and sync their seed files in parallel.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Decode bounded Zstd database assets and load verified seeds only when needed, prepare private metadata before syncing, and check private Kubernetes egress health inside sidecars.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Deny revoked preview uploads before relay and avoid redundant backup restore disk flushes.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Publish qualified service workloads and deliver immutable files through durable conversation executions.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Add waiting supervisor control and durable finite process outcomes bound to container identity.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Preserve and restore Docker workspaces through authenticated checkpoint archives with verified installation before readiness.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Overlap fresh controller provider discovery with database setup while preserving readiness checks.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Recover interrupted checkpoint transfers after a controller restart.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Publish pinned execution inputs through a bounded read-only Docker daemon-host projection.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Capture private workspace screenshots with quota, authorized downloads, retention and purge.

- [#139](https://github.com/pufflyai/pocketcoder/pull/139) [`963a21e`](https://github.com/pufflyai/pocketcoder/commit/963a21e29fb5b4ece6e8940e82321c25a47e925d) Thanks [@au-re](https://github.com/au-re)! - Public views trust forwarded HTTPS hosts from configured ingress address ranges, including WebSocket upgrades that the ingress reports as `wss`.

## 0.8.1

### Patch Changes

- [#116](https://github.com/pufflyai/pocketcoder/pull/116) [`2d0a29a`](https://github.com/pufflyai/pocketcoder/commit/2d0a29a09df9e367bda96efbd356aaec15a1d987) Thanks [@au-re](https://github.com/au-re)! - Preserve supplied conversation identities and reconcile accepted requests across workspace generations.

- [#117](https://github.com/pufflyai/pocketcoder/pull/117) [`3f8e03d`](https://github.com/pufflyai/pocketcoder/commit/3f8e03dca7f8e7dfde5f81607663d94778228bd7) Thanks [@au-re](https://github.com/au-re)! - Retain explicit conversation, activity, and terminal facts through v2 identified turns without inferring a final answer from agent status.

- [#65](https://github.com/pufflyai/pocketcoder/pull/65) [`8e9026e`](https://github.com/pufflyai/pocketcoder/commit/8e9026e435a1bef95069e7dfadb175ce7d8b3d53) Thanks [@au-re](https://github.com/au-re)! - Retain accepted native prompts through cooperative Stop.

- [#56](https://github.com/pufflyai/pocketcoder/pull/56) [`5a2bcad`](https://github.com/pufflyai/pocketcoder/commit/5a2bcad1d5b702eca27ec680d7129757945819b8) Thanks [@au-re](https://github.com/au-re)! - Allow the Docker egress initializer to read private non-root server-owned configuration before dropping its capabilities.

- [#64](https://github.com/pufflyai/pocketcoder/pull/64) [`3a1e9e9`](https://github.com/pufflyai/pocketcoder/commit/3a1e9e934e41350be310d8c95c639863d86ce9eb) Thanks [@au-re](https://github.com/au-re)! - Recover retained Kubernetes termination proof after concurrent cleanup.

- [#49](https://github.com/pufflyai/pocketcoder/pull/49) [`8696920`](https://github.com/pufflyai/pocketcoder/commit/86969200834bdf92d7973bc6e77d84d702a1f9bf) Thanks [@au-re](https://github.com/au-re)! - Require Bun 1.4.2 or newer.

## 0.8.0

### Minor Changes

- [#51](https://github.com/pufflyai/pocketcoder/pull/51) [`6252d15`](https://github.com/pufflyai/pocketcoder/commit/6252d1526e597a8325e9df4126dc93f0e4029c27) Thanks [@jenshorn](https://github.com/jenshorn)! - Add optional external launch admission with durable termination evidence and reservation reconciliation.

- [#54](https://github.com/pufflyai/pocketcoder/pull/54) [`b683aef`](https://github.com/pufflyai/pocketcoder/commit/b683aef78eb471da4ac271895c74b7935c6e82ce) Thanks [@au-re](https://github.com/au-re)! - Add verifiable workspace purge and scoped principal-key cleanup, with unresolved ownership and termination fences and provider input removal.

### Patch Changes

- [#52](https://github.com/pufflyai/pocketcoder/pull/52) [`e7afbce`](https://github.com/pufflyai/pocketcoder/commit/e7afbce70b7da49ba7293357b64f4d606497a4a2) Thanks [@jenshorn](https://github.com/jenshorn)! - Use one database connection for operator commands to avoid shutdown stalls during pool startup.

- [#51](https://github.com/pufflyai/pocketcoder/pull/51) [`6252d15`](https://github.com/pufflyai/pocketcoder/commit/6252d1526e597a8325e9df4126dc93f0e4029c27) Thanks [@jenshorn](https://github.com/jenshorn)! - Retry conflicting Kubernetes pod metadata updates while retaining termination evidence for checkpoints and cleanup.

- [#51](https://github.com/pufflyai/pocketcoder/pull/51) [`6252d15`](https://github.com/pufflyai/pocketcoder/commit/6252d1526e597a8325e9df4126dc93f0e4029c27) Thanks [@jenshorn](https://github.com/jenshorn)! - Retain Kubernetes node identity before autoscaling removes it and capture cancellation evidence for Pods that never received a node.

- [#50](https://github.com/pufflyai/pocketcoder/pull/50) [`d1522d2`](https://github.com/pufflyai/pocketcoder/commit/d1522d21b49d95421d3309493ec59bc3598f2edf) Thanks [@jenshorn](https://github.com/jenshorn)! - Retry incomplete termination after restart, keep recovery storage on process exit, and prevent heartbeats from delaying cleanup.

- [#51](https://github.com/pufflyai/pocketcoder/pull/51) [`6252d15`](https://github.com/pufflyai/pocketcoder/commit/6252d1526e597a8325e9df4126dc93f0e4029c27) Thanks [@jenshorn](https://github.com/jenshorn)! - Keep workspace capacity and provider references until termination cleanup succeeds, and retry failed warm-pool cleanup before requeueing.

## 0.7.3

### Patch Changes

- [#47](https://github.com/pufflyai/pocketcoder/pull/47) [`7a27b6b`](https://github.com/pufflyai/pocketcoder/commit/7a27b6b985594ea76f63d3d40672c2275a71ae32) Thanks [@jenshorn](https://github.com/jenshorn)! - Wait for initial warm-pool reconciliation before closing the database during server shutdown.

- [#47](https://github.com/pufflyai/pocketcoder/pull/47) [`7a27b6b`](https://github.com/pufflyai/pocketcoder/commit/7a27b6b985594ea76f63d3d40672c2275a71ae32) Thanks [@jenshorn](https://github.com/jenshorn)! - Read legacy JSON-encoded templates, workspace metadata, and checkpoint records after upgrading from 0.7.1.

- [#47](https://github.com/pufflyai/pocketcoder/pull/47) [`7a27b6b`](https://github.com/pufflyai/pocketcoder/commit/7a27b6b985594ea76f63d3d40672c2275a71ae32) Thanks [@jenshorn](https://github.com/jenshorn)! - Release preserved source storage after its last checkpoint is deleted, and retry interrupted cleanup during retention sweeps.

## 0.7.2

### Patch Changes

- [#45](https://github.com/pufflyai/pocketcoder/pull/45) [`2a3e252`](https://github.com/pufflyai/pocketcoder/commit/2a3e252f2de3ff47300e7704fd5ac8809cceacdb) Thanks [@jenshorn](https://github.com/jenshorn)! - Reuse one Kubernetes volume per PVC so workspaces with multiple persistent directories can start.

## 0.7.1

### Patch Changes

- [#38](https://github.com/pufflyai/pocketcoder/pull/38) [`3f07051`](https://github.com/pufflyai/pocketcoder/commit/3f0705136dd1a176e2c3a3c12a54bd42915c2660) Thanks [@jenshorn](https://github.com/jenshorn)! - Wait for AgentAPI to become stable before doctor sends its diagnostic message.

- [#40](https://github.com/pufflyai/pocketcoder/pull/40) [`3c779c2`](https://github.com/pufflyai/pocketcoder/commit/3c779c2d40e6b756d4501069f3fa8d3002b84e9b) Thanks [@au-re](https://github.com/au-re)! - Wait for the agent to be ready for input before sending a user message, so a workspace that is ready but still starting no longer fails with an opaque 500.

## 0.7.0

### Minor Changes

- [#36](https://github.com/pufflyai/pocketcoder/pull/36) [`ba746ae`](https://github.com/pufflyai/pocketcoder/commit/ba746aec6a78e80261d9feaa51598212b147c341) Thanks [@jenshorn](https://github.com/jenshorn)! - Add Kubernetes workspace node scheduling and ephemeral storage limits.

### Patch Changes

- [#35](https://github.com/pufflyai/pocketcoder/pull/35) [`cb12513`](https://github.com/pufflyai/pocketcoder/commit/cb125130e87697b90704f3dd70d380dfa2cf888e) Thanks [@au-re](https://github.com/au-re)! - Persist native AgentAPI transcripts when templates declare conversation restore support.

## 0.6.2

### Patch Changes

- [#28](https://github.com/pufflyai/pocketcoder/pull/28) [`0aae437`](https://github.com/pufflyai/pocketcoder/commit/0aae437eba7ee38127116ebb9c81d383bbfa52c4) Thanks [@au-re](https://github.com/au-re)! - Support root-squashed NFS workspace storage in the DigitalOcean Kubernetes example.

## 0.6.1

### Patch Changes

- [#25](https://github.com/pufflyai/pocketcoder/pull/25) [`537d96b`](https://github.com/pufflyai/pocketcoder/commit/537d96b9439a29e6903892f1538972424c8c99e2) Thanks [@au-re](https://github.com/au-re)! - Use the renamed workspace supervisor from the unified packages directory.

- [#25](https://github.com/pufflyai/pocketcoder/pull/25) [`537d96b`](https://github.com/pufflyai/pocketcoder/commit/537d96b9439a29e6903892f1538972424c8c99e2) Thanks [@au-re](https://github.com/au-re)! - Use Drizzle migration files directly in database commands.

- [#25](https://github.com/pufflyai/pocketcoder/pull/25) [`537d96b`](https://github.com/pufflyai/pocketcoder/commit/537d96b9439a29e6903892f1538972424c8c99e2) Thanks [@au-re](https://github.com/au-re)! - Republish all public packages through trusted publishing with provenance.

- [#25](https://github.com/pufflyai/pocketcoder/pull/25) [`537d96b`](https://github.com/pufflyai/pocketcoder/commit/537d96b9439a29e6903892f1538972424c8c99e2) Thanks [@au-re](https://github.com/au-re)! - Run resource actions through nested yargs handlers with scoped help.

- [#25](https://github.com/pufflyai/pocketcoder/pull/25) [`537d96b`](https://github.com/pufflyai/pocketcoder/commit/537d96b9439a29e6903892f1538972424c8c99e2) Thanks [@au-re](https://github.com/au-re)! - Explain why the CLI package exists and what it does.

## 0.6.0

### Minor Changes

- [#21](https://github.com/pufflyai/pocketcoder/pull/21) [`8ea16d7`](https://github.com/pufflyai/pocketcoder/commit/8ea16d767f18a5fa9c1a752222b08f91b450113d) Thanks [@au-re](https://github.com/au-re)! - Add restore launch input, deterministic template rendering, configurable PTY width, and the public Node SDK.

### Patch Changes

- [#20](https://github.com/pufflyai/pocketcoder/pull/20) [`ab21d6c`](https://github.com/pufflyai/pocketcoder/commit/ab21d6c7c09f1f4b019b36b93fe70b85b6280869) Thanks [@au-re](https://github.com/au-re)! - Deliver repository credentials only to create-time setup and clear them before the workspace harness starts.

## 0.5.0

### Minor Changes

- [#17](https://github.com/pufflyai/pocketcoder/pull/17) [`822218a`](https://github.com/pufflyai/pocketcoder/commit/822218ab11bfd11fe7f463dd9e0de6bc4b58d8ee) Thanks [@au-re](https://github.com/au-re)! - Add `pcd --version`, which prints the installed CLI version.

## 0.4.0

### Minor Changes

- [#10](https://github.com/pufflyai/pocketcoder/pull/10) [`19ce56e`](https://github.com/pufflyai/pocketcoder/commit/19ce56eb5f827c51a43fd0854e1500729c7b353e) Thanks [@au-re](https://github.com/au-re)! - Add principal updates and make default machine keys inherit live scopes.

- [#10](https://github.com/pufflyai/pocketcoder/pull/10) [`19ce56e`](https://github.com/pufflyai/pocketcoder/commit/19ce56eb5f827c51a43fd0854e1500729c7b353e) Thanks [@au-re](https://github.com/au-re)! - Add AgentAPI-native templates, direct workspace agent APIs, stable transcript capture, and hook-free checkpoint quiescing.

- [#11](https://github.com/pufflyai/pocketcoder/pull/11) [`e047fe6`](https://github.com/pufflyai/pocketcoder/commit/e047fe64cee4a68f9348abf5e94a32d107c4e554) Thanks [@au-re](https://github.com/au-re)! - Add a runtime-validated control-plane client and tighten idempotency, health, pagination, configuration, and API contracts.

- [#15](https://github.com/pufflyai/pocketcoder/pull/15) [`7c1cddf`](https://github.com/pufflyai/pocketcoder/commit/7c1cddfb3287f35b358aff9d421b7b8b74157e56) Thanks [@au-re](https://github.com/au-re)! - Add template-gated, audited, reconnecting workspace terminal sessions.

- [#11](https://github.com/pufflyai/pocketcoder/pull/11) [`e047fe6`](https://github.com/pufflyai/pocketcoder/commit/e047fe64cee4a68f9348abf5e94a32d107c4e554) Thanks [@au-re](https://github.com/au-re)! - Add restricted workspace networking and durable egress audit inspection.

- [#12](https://github.com/pufflyai/pocketcoder/pull/12) [`52d9c69`](https://github.com/pufflyai/pocketcoder/commit/52d9c69c604c36e80b8291496ca76554156168a7) Thanks [@au-re](https://github.com/au-re)! - Add workspace-native file attachments: streamed uploads into `$HOME/.pcd/attachments`, attachment-aware AgentAPI messages, CLI `--file` and chat `/attach` flows, and Pi image, `@path`, and `/attach` input.

## 0.3.0

### Minor Changes

- [#5](https://github.com/pufflyai/pocketcoder/pull/5) [`90ab090`](https://github.com/pufflyai/pocketcoder/commit/90ab0907456dafc216f975c9ae84836332caaff3) Thanks [@au-re](https://github.com/au-re)! - Add durable agent session history: workspace conversation transcripts are persisted and paginated, with authenticated history and deletion APIs, conversation-aware resume from checkpoints that declare support, and new `conversations:read` / `conversations:delete` scopes.

- [#5](https://github.com/pufflyai/pocketcoder/pull/5) [`90ab090`](https://github.com/pufflyai/pocketcoder/commit/90ab0907456dafc216f975c9ae84836332caaff3) Thanks [@au-re](https://github.com/au-re)! - Add configurable warm workspace pools that keep pre-provisioned workspaces ready per template version, and a `pcd pools list` command to inspect warm pool inventory and metrics.

## 0.2.0

### Minor Changes

- [#2](https://github.com/pufflyai/pocketcoder/pull/2) [`deb6b65`](https://github.com/pufflyai/pocketcoder/commit/deb6b655fe784748008bb6d1b589384505bfa1db) Thanks [@au-re](https://github.com/au-re)! - Add safe server start/status/stop lifecycle commands, workspace create waiting,
  interactive AgentAPI chat, and actionable launch-failure output.

- [#2](https://github.com/pufflyai/pocketcoder/pull/2) [`deb6b65`](https://github.com/pufflyai/pocketcoder/commit/deb6b655fe784748008bb6d1b589384505bfa1db) Thanks [@au-re](https://github.com/au-re)! - Rename the installed operator CLI executable from `pocketcoderctl` to `pcd`.

- [#2](https://github.com/pufflyai/pocketcoder/pull/2) [`deb6b65`](https://github.com/pufflyai/pocketcoder/commit/deb6b655fe784748008bb6d1b589384505bfa1db) Thanks [@au-re](https://github.com/au-re)! - Make `pcd doctor` require a correlated request/response turn, expose
  failure diagnostics and workspace change cursors, and document the complete
  PocketCoder migration and digest-pinned release flow.

- [`5aee0dd`](https://github.com/pufflyai/pocketcoder/commit/5aee0dd5c9124fd8d58a640a97e161580bc6a8a5) Thanks [@au-re](https://github.com/au-re)! - Add attach, preserve, restore, recreate, checkpoint, output, and storage maintenance commands for durable remote workspaces.

### Patch Changes

- [`865fab4`](https://github.com/pufflyai/pocketcoder/commit/865fab4b789512e5e74baa741470f33f604484eb) Thanks [@au-re](https://github.com/au-re)! - Publish the operator CLI as `@pstdio/pocketcoder-cli`.

- [`db90cc4`](https://github.com/pufflyai/pocketcoder/commit/db90cc401f00f21201970f602143ab4ebe409868) Thanks [@au-re](https://github.com/au-re)! - Use yargs for command parsing, print contextual help when required arguments are missing, and load project-scoped `.env` configuration.

- [`d06b66d`](https://github.com/pufflyai/pocketcoder/commit/d06b66df1196bf4aa99a6c479686d7061ae3f6da) Thanks [@au-re](https://github.com/au-re)! - Publish PocketCoder's bundled operator CLI while keeping its implementation packages private.
