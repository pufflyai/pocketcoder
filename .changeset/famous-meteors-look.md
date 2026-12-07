---
"@pstdio/pocketcoder-cli": patch
---

Reduce repeated database reads when recovering managed sessions and dispatching their requests. Keep managed sessions ready while their credentials renew.
