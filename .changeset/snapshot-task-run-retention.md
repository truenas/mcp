---
"@truenas/mcp-base": patch
"@truenas/mcp": patch
---

`snapshot_task_run`'s plan no longer says the snapshot the run takes is destroyed after the task's retention. A task's retention covers only the snapshots whose names fall on its schedule, so a run off the schedule takes a snapshot no task's retention is reported to remove; the plan says so and points at `snapshots_list` with `report_scheduled_removal`.
