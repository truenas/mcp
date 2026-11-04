---
"@truenas/mcp-base": minor
"@truenas/mcp": minor
---

`storage_list_datasets` reports ZFS properties on request. Pass `properties` with any of `compression`, `atime`, `recordsize`, `snapdir`, `exec`, `readonly`, `quota`, `refquota`, `sync`, `deduplication` and `encryption`, and each row carries `properties`, keyed by name, with each property's `value`, `source` and the ancestor it is `inherited_from`. A property that could not be read is null, never a default. Without the argument the tool answers as before. `dataset_set_property`'s description tells the model to read a property here before proposing a change to it.
