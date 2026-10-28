---
"@truenas/mcp-base": minor
---

Add `vm_update`, which changes one virtual machine's vCPU allocation (sockets, cores, threads), memory or autostart, after a plan stating each field as it is now and as it will be. It does not restart the machine, and says that new vCPU and memory values take effect the next time it starts. It reports the machine as the update answered with it.
