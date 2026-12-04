---
"@pstdio/pocketcoder-cli": minor
---

Run finite process templates, such as CI jobs, on E2B. The controller copies each job's output folders out of its VM before removing it, so exit codes and artifacts stay available after teardown. Set `POCKETCODER_STORAGE_BACKEND=filesystem` on an E2B controller to keep them.
