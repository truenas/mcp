---
"@truenas/mcp-base": minor
"@truenas/mcp": minor
---

`dataset_set_property` and `dataset_set_quota` refuse a system's own datasets in the plan, before anything is sent: every dataset in a boot pool (`boot-pool`, `freenas-boot`), and a pool's apps or system dataset (`.ix-apps`, `ix-apps`, `ix-applications`, `.system`) with everything beneath it. The refusal names the dataset and says TrueNAS manages its properties. `dataset_create` and `dataset_rename` read the same list, so they now also refuse the names `.ix-apps` and `ix-apps`.
