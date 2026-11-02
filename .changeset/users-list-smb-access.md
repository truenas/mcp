---
"@truenas/mcp-base": minor
---

`users_list` reports `smb`, whether each account has SMB access turned on, and `password_disabled`, whether password login is disabled for it, so a caller can confirm an account's SMB access was turned on in the web UI. Each is null where the system reported no value.
