---
"@truenas/mcp-base": minor
---

`share_access` takes an optional `account`, and answers whether that one account can read and write the share: `NONE`, `READ`, `READ_WRITE`, `WRITE_ONLY`, or `UNKNOWN` where either right could not be established. The account's group memberships are taken into account, and each right names the layer or ACL entry that grants or refuses it, or everything that could not be settled.
