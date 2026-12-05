---
"@pstdio/pocketcoder-cli": patch
---

A local Docker controller that does not run as root can delete workspace storage that the workload user wrote, such as a source checkout. Before, such a workspace stayed `terminating`.
