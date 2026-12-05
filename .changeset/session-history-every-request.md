---
"@pstdio/pocketcoder-cli": patch
---

Managed sessions keep their context when an agent restarts on the same compute: each request now carries the completed history, and interrupted, canceled or failed turns are no longer replayed as model context.
