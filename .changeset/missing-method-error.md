---
"@truenas/mcp-base": patch
---

A system that lacks an API method is now recognised from the error the API client really rejects with. On such a system `nvmeof_list` reports NVMe-oF as unsupported instead of failing, the `nvmeof_subsystem_create` plan fails saying NVMe-oF is unsupported instead of saying a check could not be made, and `smb_share_create` says its pre-check could not be run instead of refusing the share with "Method does not exist".
