---
"@truenas/mcp-base": minor
---

Add `apps_pool_set`, which chooses the pool TrueNAS applications run on where no pool has been chosen yet. It plans first and acts only once the plan is approved. A pool already in use for apps fails the plan, naming it, and so does a setting that could not be read. The check is made again just before the call. Moving apps to another pool is not offered. The result reports the job and then the app engine's status as `app_engine_status` reports it, which says whether apps are ready to install.
