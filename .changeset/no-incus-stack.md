---
"@truenas/mcp-base": patch
---

On TrueNAS 27 and later, which have no incus stack, `vms_list` and `reporting_app_vm_usage` no longer report a `virt_instance` failure, `vm_logs` no longer says the incus stack could not be read, and the `system_reboot` plan no longer calls its VM list incomplete. The `system_reboot` plan now also names the running containers, read through `container_list`. The VM and container tools describe the libvirt `vm` stack as the current one, `virt_instance` as the legacy incus VMs only TrueNAS 25.10 still carries, and the container stack as incus on 25.10 and `container.*` on 27 and later; what they called TrueNAS 26 is now TrueNAS 27.
