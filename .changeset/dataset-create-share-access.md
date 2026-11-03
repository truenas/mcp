---
"@truenas/mcp-base": minor
---

`dataset_create` accepts `share_type` APPS, and its description says who each share type lets reach the new dataset, including when the dataset takes its parent's ACL, and when to choose APPS. Its plan reads the parent's ACL and says who will be able to reach the dataset. `atime` is refused beside NFS and APPS, which set it off.
