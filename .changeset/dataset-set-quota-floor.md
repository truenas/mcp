---
"@truenas/mcp-base": patch
"@truenas/mcp": patch
---

`dataset_set_quota` refuses a `quota_bytes` or `refquota_bytes` between 1 and 1073741823 before planning, saying TrueNAS requires 0 or at least 1 GiB, instead of planning an update the middleware rejects.
