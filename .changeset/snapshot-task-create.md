---
"@truenas/mcp-base": minor
---

Add `snapshot_task_create`, which creates a periodic snapshot task for one dataset with a schedule and a retention period, after a plan that states snapshots older than the retention are removed automatically, and reports the task as the system created it.
