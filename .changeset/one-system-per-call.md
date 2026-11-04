---
"@truenas/mcp-base": minor
"@truenas/mcp": minor
---

Disruptive tools, and tools that name their target by an id, now run on one system per call: `"all"` and a list naming more than one system are refused before anything is planned. That covers `system_reboot`, `system_update_apply`, `boot_environment_activate`, `service_control`, `dataset_rename`, `app_start`, `app_stop`, `app_upgrade`, `app_rollback`, `disk_identify`, `pool_device_set_online`, `job_abort`, the VM and container power tools, `vm_clone`, `vm_update`, `user_set_locked`, `user_update`, the share, iSCSI target and NVMe-oF subsystem updates, `share_set_enabled`, `pool_scrub_task_update`, and the task tools that take an id (`scheduled_task_set_enabled`, `scheduled_task_set_schedule`, `automated_task_set_enabled`, `cloudsync_run`, `snapshot_task_run`, `replication_run`). A plan over more than one system now says how many systems it changes, and the server's approval text lists each system's calls under its name.
