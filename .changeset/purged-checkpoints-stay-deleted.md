---
"@pstdio/pocketcoder-cli": patch
---

A workspace purge now names each deleted checkpoint in the deletion journal, so a PostgreSQL database restored from before the purge keeps those checkpoints deleted, also on 0.15.4.
