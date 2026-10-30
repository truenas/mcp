---
"@truenas/mcp-base": minor
---

Add `pool_create`, which creates one data pool from disks that belong to no pool, with mirror, RAIDZ1-3 or stripe vdevs, after plan and confirmation. It erases the disks it is given, so it is the one tool the destructive-action policy admits as `irreversible`, and `AdvertisedTool.destructiveness` now carries that value for it. It refuses any disk the system lists in a pool, as a boot-pool disk, as not unused or as carrying an exported pool, at plan time and again before the call. The plan names every disk it will erase, the estimated usable capacity and how many disks can fail without losing data, and the result reports the pool as the system created it.
