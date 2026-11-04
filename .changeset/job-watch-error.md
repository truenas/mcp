---
"@truenas/mcp-base": patch
---

Every job-backed tool now reports `watch_error`: why following the job stopped before it ended, such as a dropped connection or a failed read of the job. It is null where the job ended, where the watch ran out first, and where no job was seen, so a result with `ended: false` now tells a dropped watch apart from a job still running past the watch.
