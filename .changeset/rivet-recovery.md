---
"@pstdio/pocketcoder-cli": minor
---

Rivet workspaces save each completed turn's files and restore them on a new actor after worker loss, idle release or purge of a sibling. The controller now drops a control connection that sends nothing for 45 seconds, so a frozen worker's workspace is replaced.
