---
"@truenas/mcp-base": minor
"@truenas/mcp": patch
---

`pool_create` now names each disk by its `name` and its `serial` from `disks_list`, as `{"name", "serial"}`, and refuses a disk whose name reports a different serial or none, at plan time and again before the call, so an approval cannot erase a disk other than the one it named. The plan states each disk's serial, model and size, and the step's caution names each disk with its serial. `pool_create` runs on exactly one system per call: `"all"` and a selector naming more than one system are refused before planning. A mutating tool opts into that rule with the new `MutatingTool.singleSystem`, and the catalog advertises its `systems` argument as one name.
