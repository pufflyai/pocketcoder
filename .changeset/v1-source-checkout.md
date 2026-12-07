---
"@pstdio/pocketcoder-cli": minor
"@pstdio/pocketcoder-sdk": minor
---

`pocketcoder.dev/v1` templates can declare a private Git `source`. A workspace created with `source` starts with that revision checked out by the supervisor, using a setup-only credential that the issuer revokes before any service starts. Works on Docker, Kubernetes and E2B; the image must declare the `source-checkout` runtime capability.
