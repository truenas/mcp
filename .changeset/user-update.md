---
"@truenas/mcp-base": minor
---

Add `user_update`, which changes one existing local account's full name, login shell, home directory, other groups or SMB access (off only), after a plan stating each field as it is now and as it will be, and reports the account as the update answered with it. It sets no password or other credential, and refuses a group being added that holds a privilege or grants sudo.
