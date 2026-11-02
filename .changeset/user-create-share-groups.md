---
"@truenas/mcp-base": minor
---

`user_create`'s description says which groups give an account access to shares and which give administrative rights, and that no group is added unless named. Its plan, and a new `share_connection` field on its result, say the account cannot connect to SMB shares until a password and SMB access are set for it in the TrueNAS web UI.
