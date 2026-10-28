---
"@truenas/mcp-base": minor
---

`tasks_recent_runs` can now follow one job: `job_id` reports just the job a job-backed tool such as `cloudsync_run` returned, whenever it started, and `running_only` reports only the jobs that have not ended, with no default time window. As before, no job arguments, results, credentials or logs are returned.
