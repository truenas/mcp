---
"@truenas/mcp-base": patch
"@truenas/mcp": patch
---

`dataset_rename` sends `force: true` with the rename, so it renames on current TrueNAS, which refuses every `pool.dataset.rename` without it. Read from the 25.10 and 28.0 middleware source, `force` only acknowledges that the middleware makes no safety check of its own and does not force an unmount, so a busy dataset is still rejected (unconfirmed). The tool still refuses a `force` argument, now saying it is always sent, and its description, plan and result guidance say what is sent and what it means on each version.
