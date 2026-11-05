---
"@truenas/mcp-base": patch
---

`ups_config` no longer returns the UPS `shutdown_command`, because that text can hold an inlined password, key or token. It reports `shutdown_command_configured` instead: true where a command is configured, false where none is, and null where the field could not be read. The result also carries `web_ui`, naming the web UI page that shows the command (System > Services, the UPS row's edit action); that page was not checked against the web UI's source.
