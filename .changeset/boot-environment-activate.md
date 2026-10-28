---
"@truenas/mcp-base": minor
---

Add `boot_environment_activate`, which marks an installed boot environment for the next boot so a bad update can be rolled back with `system_reboot`. It deletes nothing and does not reboot, and its plan names the environment that boots next before and after the change.
