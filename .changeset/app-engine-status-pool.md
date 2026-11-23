---
"@truenas/mcp-base": minor
---

`app_engine_status` reports `apps_pool`, the pool TrueNAS applications are kept on, so the change `apps_pool_set` makes can be read back. It is null where the system reports no pool chosen, and `apps_pool_unavailable` says why where the pool could not be read instead. The pool is read separately from the engine, so either can be reported where the other could not.
