---
"@truenas/mcp-base": patch
"@truenas/mcp": patch
---

Plans that switch on, reschedule or run a task now say what each run deletes, and put it in the step's `caution` so an approval card warns. `scheduled_task_set_enabled` and `scheduled_task_set_schedule` state a cloud sync's transfer mode, rsync's delete option, a replication's retention and from-scratch setting, a periodic snapshot task's retention and a cloud backup's `keep_last`, and say that a cron job runs an operator's command as its user. `automated_task_set_enabled` says that an init/shutdown entry runs an operator's command or script. No plan quotes the command or the script path, which can hold an inlined secret; the plan says the web UI shows it. `cloudsync_run` and `replication_run` carry the same warning as a caution. A setting that could not be read is stated as not established and still warned of.
