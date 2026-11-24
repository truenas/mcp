---
"@truenas/mcp-base": patch
"@truenas/mcp": patch
---

`job_abort` no longer lists `replication.run` among the jobs it aborts: TrueNAS 28 reports a replication run as not abortable, so the plan already refused it. Its description now says so, and that only `cloudsync.sync` has been seen on a live system to report itself abortable, the others staying (unconfirmed). `replication_run` no longer points at `job_abort` as how to stop a run.
