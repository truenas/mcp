---
"@truenas/mcp-base": minor
---

Add `replication_run`, which runs one existing replication task now, outside its schedule. The plan names the task, its datasets, its direction and the peer it replicates with, and says plainly what a run can destroy at the destination: snapshots removed under the task's retention policy, and every snapshot there where the task may replicate from scratch. The tool watches the job for a bounded time and returns how it ended, or its `job_id` to follow it by.
