---
"@truenas/mcp-base": patch
---

`user_set_locked` and `user_update` no longer leave a system with no account able to administer it. A lock, or a change of groups, after which no account is local, unlocked, has password login and is in a group holding a privilege with the `FULL_ADMIN` role is refused. Where that cannot be read in full, the plan says plainly that after the change no account may be able to administer the system. `user_update`'s plan now names the privileges each removed group gives, full administrative access included, and names a login shell that disables login. The own-account and administrator checks are made again when the change is sent, not only when it is planned.
