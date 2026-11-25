---
"@truenas/mcp-base": patch
"@truenas/mcp": patch
---

`scheduled_task_set_schedule` refuses at plan time to schedule a replication task whose `auto` is false, which TrueNAS rejects, and names the web UI page where "Run Automatically" is turned on. Where `auto` cannot be read, the plan says the call may be rejected. A null schedule on a replication task is described as running after its periodic snapshot task only for a task that runs automatically.
