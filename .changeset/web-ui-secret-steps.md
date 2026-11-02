---
"@truenas/mcp-base": minor
---

Where a tool stops at a password, it now names the web UI page where a person does that step, the account it is for, and what to set there. This covers `user_create`'s plan and result, a refused `password` or `smb` on `user_create` and `user_update`, `user_update`'s plan for turning SMB off, `smb_share_create`'s refusal when the system has no SMB user, and an account without SMB access in `share_access` and `smb_share_create`. The page is Credentials > Users, with a path that selects the account (`/ui/credentials/users?username=<name>`). `user_create`'s result also carries the step as `web_ui`, with `page`, `path`, `item` and `action`. No password is asked for, taken or returned.
