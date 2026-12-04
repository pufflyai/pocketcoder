---
"@pstdio/pocketcoder-cli": minor
"@pstdio/pocketcoder-sdk": minor
---

Add `POST /v1/sessions/{id}/purge` and `client.sessions.purge`, which close a managed session and delete every workspace it used, its saved files, attachments, generated files and history, with one retry-safe receipt.
