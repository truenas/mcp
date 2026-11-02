---
"@truenas/mcp-base": minor
---

`smb_share_create` takes an optional `accounts`, the usernames the share is meant for, and its plan says which of them the share will not admit and why: an account without SMB access, a locked one, a share created switched off, or the filesystem ACL on the path. Where the system refuses the share for want of an SMB user and has no local SMB user yet, the error says so in plain words and that an account's password and SMB access have to be set in the web UI first.
