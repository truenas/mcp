# @truenas/mcp-base

Shared core library for TrueNAS MCP: the tool catalog, system registry, safety
model, and multi-system fan-out used by both the standalone community server
and the TrueNAS Connect browser adapter.

> **Early access.** truenas-mcp is in early access: do not connect it to
> production systems. Use it only with test or lab systems whose data you can
> afford to lose. Its tools change the systems they are connected to
> (`pool_create` erases disks, `system_update_apply` and `system_reboot` take a
> system down), and a 0.x minor release may change the config or the tools in
> ways that break what worked before.

The core is a plain TypeScript library with no environment assumptions — no
filesystem, no process, no DOM. Everything environment-specific (credentials,
confirmation UX, audit sinks) enters through injected interfaces.

## What it implements

- **Tool catalog** — curated tools with role metadata; a tool that composes an
  operation nothing takes back is rejected at registration by policy, save the
  two the policy admits, each by its own decision: `pool_create` and
  `vm_console_write`.
  Read-only family:
  `system_info`, `system_update_status`, `system_reboot_info`,
  `audit_log_query`, `audit_config`, `security_config`, `system_general_config`,
  `system_ntp_status`, `ups_config`,
  `storage_pool_status`, `storage_pool_topology`, `storage_scrub_history`,
  `pool_resilver_config`, `pool_resilver_status`, `pool_scrub_tasks_list`,
  `boot_pool_status`,
  `storage_list_datasets`, `datasets_quota_report`, `dataset_permissions`,
  `system_dataset_config`,
  `disks_list`, `disks_temperature`, `apps_list`,
  `app_engine_status`, `apps_update_summary`, `app_logs`, `app_catalog_details`,
  `app_config`,
  `vms_list`, `vm_logs`, `vm_console_read`, `vm_devices`, `vm_memory`,
  `vm_guest_addresses`,
  `iso_download_status`, `container_list`,
  `alerts_list`, `snapshots_list`,
  `replication_status`, `replication_topology`,
  `snapshot_tasks_list`, `cloudsync_tasks_list`, `automated_tasks_list`,
  `tasks_recent_runs`,
  `shares_list`, `share_access`, `nfs_clients`, `smb_clients`, `iscsi_list`,
  `nvmeof_list`, `fc_list`,
  `users_list`,
  `directory_services_status`, `privileges_list`, `network_interfaces`,
  `network_config`,
  `certificates_list`, `cloud_credentials_list`, `alert_settings`,
  `reporting_utilisation`, `reporting_disk_io`, `reporting_space_trends`,
  `reporting_app_vm_usage`, `services_status`, `ha_status`,
  `system_health_report`, `fleet_compliance_report`, `fleet_health_rollup`,
  `systems_connection_status`.
  Mutating family, all of them two-phase plan/confirm and all
  `destructiveness: 'reversible'`: `snapshots_create`, `alerts_dismiss`,
  `alerts_restore`, `scheduled_task_set_enabled`,
  `scheduled_task_set_schedule`, `cloudsync_run`,
  `automated_task_set_enabled`, `snapshot_clone`, `snapshot_task_run`,
  `snapshot_task_create`, `replication_run`, `snapshot_set_hold`, `vm_start`, `vm_stop`, `vm_restart`, `vm_clone`,
  `service_control`, `service_set_start_on_boot`, `container_start`,
  `container_stop`, `container_restart`, `pool_scrub_task_create`, `pool_scrub_task_update`, `pool_scrub_run`, `share_set_enabled`,
  `smb_share_create`, `smb_share_update`, `nfs_share_create`,
  `nfs_share_update`, `iscsi_target_create`, `iscsi_target_update`,
  `nvmeof_subsystem_create`, `nvmeof_subsystem_update`, `user_create`,
  `user_set_locked`, `group_create`, `user_update`, `dataset_set_quota`, `pool_device_set_online`,
  `dataset_set_property`, `dataset_create`, `dataset_rename`, `dataset_set_permissions`, `disk_identify`,
  `certificate_csr_create`, `alert_class_set`, `app_upgrade`, `app_rollback`,
  `app_start`, `app_stop`, `apps_pool_set`, `app_install`, `vm_create`, `vm_disk_image_import`, `vm_update`,
  `vm_device_order_set`, `vm_device_add`, `vm_device_update`, `vm_device_detach`,
  `iso_download`, `system_update_apply`, `boot_environment_activate`, `system_reboot`,
  `job_abort` — and the two mutating tools registered
  `destructiveness: 'irreversible'`. `pool_create` creates a data pool from disks that
  belong to no pool and ERASES them, refusing any disk the system lists in a
  pool, as a boot-pool disk, as not unused or as carrying an exported pool, at
  plan time and again before the call, and its plan names every disk it erases, the estimated usable capacity
  and how many disks can fail. `vm_console_write` types text and named keys
  into a running VM's serial console, taking the VM by id alone so a name
  cannot come to mean another machine after approval: the guest acts on them as if a person
  typed them, which at an installer or a root shell can be anything, and
  nothing takes a keystroke back; its plan states every byte it sends. Of all these, `cloudsync_run`, `snapshot_task_run`, `replication_run`, `vm_stop`, `vm_restart`,
  `service_control`, `container_stop`, `container_restart`,
  `certificate_csr_create`, `app_upgrade`, `app_rollback`, `app_start`,
  `app_stop`, `apps_pool_set`, `app_install`, `vm_disk_image_import`, `system_update_apply`, `pool_scrub_run`,
  `system_reboot`, `dataset_set_permissions` and `pool_create` the twenty-one that start a background job
  (and `dataset_create` too, when given an owner or mode),
  which each watches for a bounded time and then reports on rather than waiting
  out — and `container_start` the one whose answer depends on the version it is
  talking to, a job on TrueNAS 25.10 and a synchronous call on 27 and later,
  which its result says rather than flattening.
  The three VM power tools, together with `vm_clone`, `vm_create`, `vm_update`,
  `vm_device_order_set`, `vm_device_add`, `vm_device_update`, `vm_device_detach`
  and `vm_console_write`, are the catalog's only mutations
  over the libvirt-backed `vm` stack, the current one on every supported
  version, and the power tools between them are
  what makes
  `destructiveness: 'reversible'` true in the strong sense for the first time
  here: the reversal of a start is a stop, and both are tools rather than calls
  a reader has to go elsewhere for. What each still owes its description is what
  the field cannot say — a forced `vm_stop` destroys the domain with whatever
  the guest had not written, and `vm_restart` hides two decisions its own API
  params do not mention, forcing after the shutdown timeout and overcommitting
  memory on the way back up, neither of them the caller's to make.
  `vm_clone` copies a VM, its devices and the zvols behind its disks into a new
  machine, so it destroys nothing and still consumes pool space — its plan names
  the disks it read and what they come to, or says outright that it could not
  read them, which is not the same answer as a machine with no disks. A device
  it can neither read as a disk nor rule out as one makes that figure a floor
  rather than a total, and a `DISK` device that named no zvol is named as that
  rather than counted as one. It is
  `reversible` in the same narrow sense `snapshot_clone` is: nothing here
  deletes the machine it makes, or its zvols, and the description says so beside
  the field. Its method answers a bare boolean that does not name what it
  created, so the clone is identified by listing every VM before the call and
  again after it and taking the id that appeared — and where no name was given,
  the name the middleware derives is read back rather than predicted, since the
  rule it derives by is not on this API surface.
  `vm_create` makes a new machine with one disk on a new zvol, one NIC and an
  optional installer CDROM, and leaves it stopped: `autostart` and
  `ensure_display_device` are always sent as false. It is `vm.create` followed
  by one `vm.device.create` per device, and the plan names each call. Its plan
  fails on a zvol name that is taken, a parent dataset that is not there, a NIC
  interface the system does not list and an ISO path that does not stat, and
  states the zvol's size against the pool's free space. A device that fails
  after the machine is made is reported, with `complete` false, rather than
  thrown or rolled back, since nothing here deletes a VM or a zvol. The NIC's
  MAC is read back off the answer. It takes the disk's bus (AHCI unless
  asked for VIRTIO), the NIC's model (E1000 unless asked for VIRTIO) and MAC,
  and with an ISO which of the CD-ROM and the disk boots first, sent as each
  device's `order`; a name with anything but letters, digits and `_` fails
  the plan, as TrueNAS would refuse it. It takes `cpu_mode`, and with
  CUSTOM a `cpu_model` the system offers. With neither it sends neither, so
  TrueNAS's own default applies: currently a generic CPU that some current
  guests will not boot on, which the plan warns of.
  `vm_update` changes one machine's virtual sockets, cores, threads, memory,
  CPU mode and model or autostart, sending only the fields named, except that
  a host CPU mode also clears the stored model, which TrueNAS requires. Its plan states each one as it is
  now and as it will be, and the vCPU total the machine sees before and after.
  It never starts, stops or restarts the machine: new vCPU, memory and CPU
  mode values take effect at its next start, so a running machine keeps its current ones
  until then, which the plan and the result say. Its plan fails where the
  middleware would refuse the change: memory below the machine's memory floor,
  a vCPU total a pinned machine's `cpuset` does not count, or a CPU model
  outside CUSTOM or not offered. The result is the
  machine as the update answered with it.
  `vm_device_order_set` changes one device's `order`, its place in the
  machine's boot sequence, so a machine installed from a CD-ROM can boot its
  disk while the image stays attached. It sends `order` alone, detaches and
  deletes nothing, and takes effect at the machine's next start. Its plan names
  the device by kind and path as well as id, its order now and requested, and
  the machine's whole sequence. Where another device of the machine already has
  the requested order, the plan names it and says TrueNAS may renumber the
  machine's other devices; the result lists the orders they have afterwards.
  `vm_device_add` adds one device to an existing machine: a disk on a new zvol,
  a disk on a zvol that exists (such as one `vm_disk_image_import` made), a NIC
  or a CD-ROM. Its plan fails where any machine `vm_devices` lists already has
  the zvol, naming that machine, and where that could not be read, since two
  running guests writing to one zvol corrupt it; `execute` checks it again. It
  sends no `order` unless asked for one, and refuses one the machine already
  uses, so no other device is renumbered.
  `vm_device_update` swaps a CD-ROM's image, or changes a NIC's interface, model
  or MAC address, sending only what is named.
  `vm_device_detach` detaches a disk, CD-ROM or NIC, which is also how an ISO is
  ejected. It always sends `zvol`, `raw_file` and `force` as false, so no
  storage is deleted, and refuses a request to delete it; its plan names the
  zvol or file left behind, and fails for a running or suspended machine, as
  TrueNAS would refuse it. An add or a change takes effect at the machine's
  next start. Display devices and USB and PCI passthrough are outside all three.
  Every tool that takes one virtual machine names it `vm`. The power tools,
  `vm_clone` and `vm_update` still accept `id`, their former name for it, as a
  deprecated alias for one release, and refuse a call that passes both; their
  schemas advertise only `vm`, so a host that validates arguments against the
  schema refuses `id` before the tool sees it;
  the `id` of `vm_device_order_set`, `vm_device_update` and `vm_device_detach` is
  a device's, not a machine's, and keeps its name.
  `vm_disk_image_import` converts a qcow2, qed, raw, vdi, vhdx or vmdk image
  already on the system into a new zvol. The middleware converts only into a
  zvol that exists, so the tool makes it first with `pool.dataset.create` and
  then starts `vm.device.convert`, building `source` and `destination` itself.
  The caller gives the zvol's size, because the image's virtual size is not
  readable on this API surface; a zvol smaller than a raw image fails the
  plan where the image's size was read, since there the file size is the
  virtual size. A conversion that fails after the zvol is made is reported with
  the zvol named, and the zvol is not deleted.
  `iso_download` puts an installer ISO onto a system from a URL, so
  `vm_create` can take it as `iso_path`. No method on this API surface fetches
  a URL onto the system, so the adapter's `FileTransferer` downloads it where
  the server runs, checks any SHA-256 asked for, and only then uploads it with
  `filesystem.put`; a mismatch writes nothing to the system. The path must be a
  new `.iso` file under a pool's mountpoint in a directory that exists: the
  plan fails on anything already there, and the transferer checks again
  just before the upload; `filesystem.put` has no create-only mode, so the
  plan says a file made between that check and the write would still be
  overwritten. The plan states the space `filesystem.statfs` reports
  available and contacts nothing but the system; the download is bounded by
  that space, read again at execute, and stops with nothing written when the
  URL declares or sends more. The transfer runs in the background of the server, is watched for a bounded
  time, and `iso_download_status` follows it by `transfer_id`, with what
  `filesystem.stat` reads at its path; it is kept only by the server process
  that started it.
  `system_update_apply` installs the update `system_update_status` reports as
  available, into a new boot environment, and never reboots: `update.run` is
  always sent `reboot: false`, and it takes no train, version or file. Its plan
  fails where no update is available, where availability could not be read,
  and on a system licensed for HA. Whether the new boot environment is marked
  for the next boot is not established from here, so the result reads the boot
  environments back after the watch rather than assuming it. Pool feature flags
  are not upgraded.
  `boot_environment_activate` marks one installed boot environment, by the
  `name` `boot_pool_status` reports, for the next boot — with
  `system_reboot`, how a bad update is rolled back. It deletes nothing and does
  not reboot. Its plan names the environment running, the one marked for the
  next boot now and the one marked after, and fails for a name the system does
  not list or an environment it reports `can_activate` false for; activating
  the environment already marked is not an error. The result reports the
  previously marked environment, which is what undoes the change.
  `system_reboot` reboots a system with a required reason, passed to
  `system.reboot` unmodified; `delay` is refused. Its plan names what the
  reboot interrupts — VMs, containers and apps not reported stopped, connected
  NFS clients and jobs not reported as ended, read through `vms_list`,
  `container_list`, `apps_list`, `nfs_clients` and `tasks_recent_runs` — and
  names any of those reads that failed as not established. SMB, iSCSI, NVMe-oF
  and Fibre Channel sessions are not read, and the plan says so. On an HA system it reboots the connected node
  and points at `ha_status`. The connection dropping mid-job is the ordinary
  outcome, so `ended: false` is not a failed reboot; the result carries the
  `system.boot_id` read just before the call, to compare against
  `system_reboot_info`'s `boot_id` once the system is back — on the same node,
  which after an HA failover it may not be.
  `job_abort` stops one running job by the `job_id` the job-backed tools
  return, and only a job whose method is on a fixed list of data-movement jobs
  — `cloudsync.sync`, `cloud_backup.sync`, `rsynctask.run`,
  `pool.snapshottask.run` and `vm.device.convert` — and that reports itself
  abortable; its plan fails for anything else, and for a job that has already
  ended. `replication.run` is not on the list: TrueNAS 28 reports its jobs as
  not abortable, so nothing here stops a replication run. The plan names the job's method, description, progress and start
  time, and what an aborted run of that method leaves behind. The confirmation
  binds the id rather than the job, so the call reads the job again first and
  refuses, sending nothing, where the id then names a job off the list or one
  that does not report itself abortable. After the call it
  follows the job for a bounded time and reports the state it ended in: a job
  that finished first is not an error, and one still running is reported as
  not confirmed. What the run already did is not undone.
  `snapshot_clone` is the additive route
  back to a snapshot's data: it deletes nothing and modifies no dataset that
  exists, which is what lets the catalog decline the rollback that answers the
  same question destructively — though the clone it adds does pin its source
  snapshot, which cannot then be destroyed while that clone is there, and its
  description leads with that. `snapshot_set_hold` is the one mutation that
  prevents data loss rather than risking it: it places TrueNAS's hold on a
  snapshot, or removes the holds on one, and since nothing here deletes a named
  snapshot it is the only protection the catalog can offer the snapshot an
  operator would recover from. The two directions are not symmetric — placing a
  hold adds the `truenas` tag alone, removing one removes every hold tag on the
  snapshot, including any this catalog never reported — which its description
  and its plan both state.
  `service_control` starts, stops or restarts one of the system's services, and
  is the mutating half of what `services_status` reads. It is ONE tool over
  three verbs where the VM power tools are three, because the middleware offers
  one method — `service.control(verb, service)` — rather than three; `RELOAD`
  is its fourth verb and is deliberately not offered, since a reload leaves the
  service running and is neither a start, a stop nor a restart. A service
  already in the state the verb aims at is planned and called like any other,
  and reported as having been there already. It does not change whether a
  service starts at boot, which is the other half of what `services_status`
  reports; `service_set_start_on_boot` changes that, by the same service name,
  and does not start or stop the service now. Its method answers a row id
  rather than the service, so the setting is read back after the call.
  `destructiveness`
  is about a tool's own operation and not about the data that operation acts
  on: `cloudsync_run` starts a task whose own `transfer_mode` may delete data
  for good, `snapshot_task_run` starts a run that ends in a system-wide
  retention pass that destroys snapshots belonging to every periodic snapshot
  task and not only the one being run, `replication_run` starts a run whose
  task's retention policy, or its permission to start from scratch, can destroy
  snapshots at the destination, `vm_stop` and `vm_restart` can
  destroy a running domain outright, and a `service_control` stop or restart
  disconnects every client the service was serving, which can leave a file half
  written on the far side — which each tool's description and plan
  state and this field does not.
  `scheduled_task_set_enabled` and `automated_task_set_enabled` switch a task
  on or off between them and neither covers the other's kinds: the first takes
  the six that run on a schedule, and the second the init/shutdown scripts,
  which run at a point in the system's lifecycle instead.
  `scheduled_task_set_schedule` changes when one of those six runs and sends
  nothing but the schedule — all five cron fields at once, never a partial
  one. Two consequences reach past "when": giving a replication task with no
  schedule of its own one changes what triggers it, and is not undoable from
  here; and a periodic snapshot task's schedule decides which existing
  snapshots its retention owns, so its plan reports what the middleware says
  the change does to them.
  `snapshot_task_create` makes a periodic snapshot task for one dataset, with
  the schedule `scheduled_task_set_schedule` takes for one and a retention
  period, created enabled. A schedule sent without a window is sent the whole
  day. Its plan leads with what the task destroys: every snapshot it takes is
  removed once older than the retention, by the system-wide pass that ends each
  run. The naming schema and the other fields it does not take are left to the
  system's defaults, and nothing here deletes a periodic snapshot task.
  `pool_scrub_task_create` and `pool_scrub_task_update` add a periodic scrub
  task to a data pool, named by the pool's name, and change one's schedule,
  threshold, description or enabled state; `pool_scrub_tasks_list` is where
  their ids come from, and is when a pool's next scrub is arranged where
  `storage_scrub_history` is when its last one ran. Schedules are sent as all
  five cron fields and stated in the plan exactly as sent, and `threshold`
  carries no unit because none is reported. Nothing here deletes a scrub task.
  `pool_scrub_run` starts, pauses or stops a scrub on one data pool now, named
  by the pool's name. It watches the job for a bounded time and then reports
  the pool's scrub as `storage_scrub_history` reads it, which is also how a
  scrub is followed afterwards. STOP discards the scrub's progress; PAUSE keeps
  it for a later START to resume.
  `pool_device_set_online` takes one device in a data pool offline or brings it
  back, named by the pool's name and the `disk` `storage_pool_topology`
  reports. Taking a device offline is refused, at plan time and again when the
  call is made, wherever its vdev would be left unable to serve its data — a
  striped `data`, `special` or `dedup` device, the last ONLINE member of a
  mirror, a RAIDZ or dRAID member past its parity — and wherever that could not
  be read, or while a resilver is running on the pool; a `log`, `cache` or
  `spare` device is not refused. Its plan states the vdev's type and every
  member's state, and that bringing a device online does not repair it, saying
  whether a resilver follows. It does not replace or detach a
  device.
  `share_set_enabled` switches one SMB share or NFS export on or off, named by
  `protocol` and `id` together as `shares_list` reports them, and is the first
  mutating tool a `Sharing` credential reaches without full access. Disabling a
  share cuts off the clients connected to it, which its plan says; a share on a
  locked encrypted dataset serves nothing even when enabled, which its result
  reports as `locked`.
  `smb_share_create` makes one SMB share over a dataset's mountpoint or a
  directory inside one, always with the `DEFAULT_SHARE` purpose, and
  `smb_share_update` changes an existing one's name, path, comment, read-only,
  browsable or enabled setting. Neither touches a share's preset options or
  audit settings, and neither asks for any change to the dataset's ACL. The
  create plan names the dataset the path belongs to, every share already
  answering to the name in any letter case, and what the system's own pre-check
  said; the update plan states each value beside the one it replaces. Given the
  `accounts` a new share is meant for, the create plan also says which of them
  it will not admit and why, from each account's SMB access and the path's
  ACL. A share refused because the system has no SMB user yet is reported in
  plain words, pointing at the web UI. The create plan also states whether the
  SMB service is running and set to start at boot, and by default starts it and
  sets it to start at boot as two more steps approved with the share, so one
  approval leaves a share people can connect to after a reboot too;
  `start_service: false` leaves the service alone and the plan says whether
  anyone can connect. The result reports the service as read after the call.
  Nothing here deletes an SMB share.
  `shares_list`, `smb_share_create` and `nfs_share_create` report the
  addresses a computer opens each share on: `\\host\share` and
  `smb://host/share` for SMB, `host:path` for NFS, built from the host the
  catalog is connected over and null where that cannot be read or is a tunnel
  on the catalog's own machine. The system's NetBIOS name or hostname is given
  beside them as an alternative, marked as working only where the network
  resolves it, and the descriptions tell the model not to build an address
  itself.
  `nfs_share_create` exports a dataset's mountpoint or a directory inside one
  over NFS, and `nfs_share_update` changes an existing export's path, comment,
  networks, hosts, read-only, identity mapping, security or enabled setting.
  Neither touches an export's aliases or snapshot directory, and neither asks
  for any change to the dataset's ACL. Both plans say in words which clients
  may mount the export — an empty `networks` beside an empty `hosts` is any
  client, not nobody — and what identity mapping applies; the create plan also
  names the dataset and every export already covering the same, a parent or a
  child path. Nothing here deletes an NFS export.
  `iscsi_target_create` makes one iSCSI target, always with mode `ISCSI`, and
  `iscsi_target_update` changes an existing one's name, alias, portal groups or
  authorised networks. Neither touches a target's mode or iSCSI parameters, and
  neither maps an extent, so a created target serves no storage — which its plan
  says. Every portal, initiator group and CHAP credential a group names is
  resolved when the plan is made and named in words, a CHAP credential by its
  tag and user only, never its secrets; `auth` is matched on the credential's
  tag rather than its id. Both plans say who may connect — a null initiator is
  any initiator, `NONE` is no CHAP. Nothing here deletes an iSCSI target.
  `nvmeof_subsystem_create` makes one NVMe-oF subsystem and
  `nvmeof_subsystem_update` changes an existing one's name, NQN or whether it
  admits any host. Neither touches a subsystem's tuning fields, and neither adds
  a namespace, allows a host or publishes on a port, so a created subsystem
  serves nothing — which its plan says. Where no NQN is given the system derives
  one, and the result reports it read back rather than predicted. Both plans say
  in words where any host reaching a published port may connect, and on a
  system without NVMe-oF both plans fail saying so. Nothing here deletes an
  NVMe-oF subsystem.
  `user_create` makes one local account with password login disabled and no
  password, in a primary group and any further groups that already exist,
  named and resolved to ids. It takes no password, sudo commands, uid or group
  creation, and SMB is always off for the account, since SMB authenticates with
  a password hash. A group that holds a privilege — read from
  `privileges_list`'s source — or that grants sudo commands is refused, at plan
  time and again when the account is created, because membership in either is
  administrative authority. Without an SSH key nobody can log in to the new
  account, which its plan says. Its plan and result also say the account
  cannot connect to SMB shares until a person sets a password and SMB access
  in the TrueNAS web UI, and its description says which groups give share
  access and which give administrative rights; no group is added unasked.
  Nothing here deletes a user.
  Wherever a tool stops at a password — `user_create`, `user_update`,
  `smb_share_create` and `share_access` — its plan, result or error names the
  web UI page where a person does that step (Credentials > Users), a path that
  opens it with the account selected, and what to set there. `user_create`'s
  result also carries that step as `web_ui`, so an assistant can link to it.
  No password is ever asked for, taken or returned.
  `user_set_locked` locks or unlocks one local account, named by the `id`
  `users_list` reports, and sends nothing but `locked`. Whether a lock revokes
  the account's API keys or ends its open sessions is not established, and its
  description and plan say so rather than promising either; it does neither
  itself. It refuses a directory, `builtin` or `immutable` account, and refuses
  to lock the account the catalog is itself signed in as. Its plan names the
  privileges the account's groups hold, since locking the last account holding
  one is a lockout.
  `group_create` makes one local group, optionally with existing local accounts
  as members, named by username and resolved to ids at plan time and again when
  the group is created, and optionally available to SMB; SMB is off unless
  asked for. It takes no sudo commands, since those would make every member an
  administrator, and no gid: the system chooses it, and the result reads the
  group back to report it. A privilege names a local group by gid, so the plan
  names every gid a privilege holds that no group has, and the result reports
  the roles the group holds. Nothing here deletes a group.
  `user_update` changes one local account's full name, login shell, home
  directory, other groups or SMB access, named by the `id` `users_list`
  reports, and sends only the fields given; its plan states each as it is now
  and as it will be. `groups` is the complete new set, and the plan names what
  is added and removed; a group being added is refused where it holds a
  privilege or grants sudo, as `user_create` refuses one. It takes no password,
  SSH key or other credential, so `smb` turns SMB access off and never on,
  since TrueNAS turns it on only with a new password. It refuses a directory,
  `builtin` or `immutable` account, and changing the groups of the account the
  catalog is signed in as.
  `dataset_set_quota` sets, changes or removes one dataset's `quota`, its
  `refquota`, or both, in bytes; `0` and null both remove a limit. It is the
  mutating half of `datasets_quota_report` and reads the limits the same way.
  Its plan states each limit as it is now and as it will be, beside the usage
  that limit caps. A limit below that usage fails the plan, because ZFS refuses
  one; a limit exactly at it is accepted, and the plan says writes will then
  fail. A volume is refused, since it has neither limit. It does not touch the quota
  alert thresholds, per-user or per-group quotas, reservations, or a volume's
  size.
  `dataset_set_property` sets one of `compression`, `atime`, `recordsize`,
  `snapdir`, `exec` and `readonly` on one dataset, or sets it back to
  inheriting. Those are the properties whose change loses no data and is undone
  by setting it back. `snapdir` can still expose data: anything but `DISABLED`
  leaves every snapshot's copy of the dataset readable under `.zfs/snapshot`,
  including through its shares, and the plan says so. `sync`, `deduplication`, `checksum`,
  `copies`, `acltype` and `aclmode` are deliberately not settable. A value is
  checked against the values the API declares for that property, and a
  `recordsize` against the system's own list of sizes. `recordsize` cannot be
  set to inherit, because the API does not say it accepts that. The plan states
  the current value and where it comes from. It says that `compression` and
  `recordsize` do not rewrite data already written, and that `readonly` on makes
  writes fail. The result reports the value and source before and after.
  `dataset_create` creates one filesystem dataset under a parent that must
  already exist; it never creates intermediate datasets, and refuses a name that
  exists, has a character ZFS does not accept, or is `ix-applications` or
  `.system`. Volumes are not created here. Encryption is inherited from the
  parent and no key or passphrase is taken; the plan says whether the new
  dataset will be encrypted, and under which encryption root. It can set
  `comments`, `compression`, `atime`, `recordsize`, a quota and a refquota, and
  a `share_type` of GENERIC, SMB, NFS or APPS, and the plan names each one sent.
  The description says who each share type lets reach the dataset, and when to
  choose APPS; the plan reads the parent's ACL and says who will. A `user`,
  `group` or `mode` is set on the new mountpoint after the create, as
  `dataset_set_permissions` sets it; a mode is refused where the new dataset
  will carry an ACL beyond it, and a failure of that second call is reported
  with `complete: false`, the dataset left made. The result reports the new
  dataset through `storage_list_datasets`' fields. No tool here deletes a
  dataset, so undoing a create is a person's job.
  `dataset_set_permissions` sets the owner, group or mode of one dataset's
  mountpoint, the mutating half of `dataset_permissions`, and never
  recursively. It refuses the system's own datasets, a volume and a dataset not
  mounted at its path, and checks the last two again just before the call. A
  mode on a path whose ACL says more than its mode is refused unless
  `strip_acl` is set, which removes the ACL. The plan cautions that nothing
  here puts it back, and the plan and the result list every entry removed, read
  again just before the call, so a person can restore them; an ACL that cannot
  be read whole refuses the strip. The plan states the current owner, group and
  mode; the result reads them back when the job's watch ends.
  `dataset_rename` renames one dataset within its pool, children included,
  and refuses a pool's root dataset, the system dataset, another pool, a name
  that exists and a parent that does not. Its plan lists what
  `pool.dataset.attachments` reports refers to the dataset, by type and name,
  and does not claim those references will be updated. It sends `force` as
  true, which TrueNAS requires before a rename and which, read from the
  middleware source, does not unmount a busy dataset (unconfirmed). The result
  reports `renamed` from a read of both names after the call.
  `disk_identify` turns the locate light of the enclosure slot one disk sits in
  on or off. The slot is the one `enclosure2.query` lists the disk's device in,
  and a disk no slot lists fails the plan, as a system without a managed
  enclosure. The plan names the disk's serial, model and pool beside the
  enclosure and slot. The result reads the slot's locate state back where the
  slot reports one, and otherwise says no state was read. `disks_list` reports
  each disk's identify light the same way later, with whether a managed
  enclosure slot lists the disk at all.
  `certificate_csr_create` has the system generate a private key and a
  certificate signing request, and returns the CSR to send to a certificate
  authority. The key never leaves the system: no key, passphrase or certificate
  is taken, and the job's answer is read by named field so the key it carries
  is never returned. A name already in use fails the plan, and `key_length` and
  `ec_curve` are each accepted only beside the key type they describe. The plan
  states the subject and alternative names the request will carry. Its job is
  watched for a bounded time; where that ends first the CSR is not returned,
  and no tool here returns it later. Nothing here deletes a certificate.
  `alert_class_set` changes one alert class's severity level or notification
  policy, or removes the class's stored setting so it returns to its defaults.
  It is the mutating half of `alert_settings`' `class_overrides`. A class the
  system does not list fails the plan. The update takes the whole per-class
  map, so the call reads it immediately before writing and writes every other
  class back unchanged. The plan says that a change someone else makes to
  another class in between is overwritten, and says in words that `NEVER`
  sends the class nowhere. The result reads the class's setting back off the
  update's response. It does not change alert destinations.
  `app_upgrade` and `app_rollback` move one installed application to a named
  or latest catalog version, and back to a version the system lists among the
  ones it can roll back to. Both plans fail on an application the system does
  not list, and on an app engine reported as not running. The upgrade plan
  states the current and target versions and whether host paths are
  snapshotted, which they are by default. Neither takes `values`, and the
  rollback always sends `rollback_snapshot: false`, so it never restores the
  app's volume snapshot. A rollback restores the version and not the data an
  upgrade may have migrated, which both descriptions and plans say. The job's
  answer and the listing read after the watch are reported by named field, so
  the app's `config` is never returned.
  `app_start` and `app_stop` start and stop one installed application, with
  the same two plan refusals. The plan names the app, its version and its
  state. A stop's plan says whatever the app serves is interrupted. An app
  already in the requested state is not refused, and the result says so, but
  starting a running app is not a no-op: the middleware recreates its
  containers, which the plan says. The result reads the app's state before the
  call and when the watch ends.
  `apps_pool_set` chooses the pool apps run on, only where none has been
  chosen. A pool already in use, or a setting that could not be read, fails
  the plan, and the same check is made again just before the call. It never
  moves apps to another pool, and nothing here clears the pool again. The
  result reads the app engine when the watch ends, as `app_engine_status`
  does, which says whether apps are ready to install; `app_engine_status`
  also reports which pool apps use, or that none has been chosen.
  `app_install` installs one app from the TrueNAS app catalog with its install
  form's defaults, and can attach folders the person already has. It takes no
  `values`, since an app's settings routinely hold passwords. Where the form
  requires a password or other secret, or any other setting with no default,
  the plan fails, naming each one and the web UI page holding that app's
  install form, where the person installs it instead. The plan says what is
  installed, which folders the app can reach and the port its web interface
  is published on. It also says whether each folder's permissions let in the
  account the app runs as. Where they do not and the folder is empty, the plan
  offers an entry, and `grant_access` on that folder gives that account access
  through the form's own ACL option: one entry for that user alone, read for a
  folder attached read-only and modify for one attached read-write, added to
  what is there. Nothing is given that `grant_access` did not ask for. A folder
  that already holds files, or has ACLs switched off, is left as it is, and the
  plan says the app will probably not reach it and names the web UI page where
  a person can fix that. The catalog and the form are read again just before
  the call; the folders are not. The result says whether the app is running
  when the watch ends.
  Nothing here deletes an app.
  `app_catalog_details` reads what the catalog offers rather than what is
  installed. A `search` reports what the catalog's listing says about each
  match. Naming up to ten apps also reports each one's versions and what the
  latest version's install form asks for: the key, default and other kinds of
  each storage entry, the ports in its network section with their default
  numbers and whether they are published by default, whether host networking is
  offered and on, the default CPU and memory limits, the secrets the person has
  to choose, and any other required setting with no default, with its type,
  choices and constraints. A secret is only ever named. The result asks the
  caller to confirm the storage, port and host networking defaults with the
  person before `app_install`. The form is read the way `app_install` reads it,
  so an app reported as needing a secret is one `app_install` refuses. The
  readme and changelog are not reported.
  `app_config` reads an installed app's current settings, labelled by the
  form of the version it runs (`app.config` for the values, `app.query`'s
  `version_details` for the form). The middleware redacts nothing there, so
  the form is an allow-list: a value is shown only where a question covers
  it, neither it nor a group above it is marked `private`, and it is a single
  value. Everything else (secrets, the `ix_*` keys the system adds, keys an
  older version left, the values of free-form environment entries) is listed
  as withheld with whether it is set, and nothing is shown where the form
  cannot be read. A custom app shows only its services' names, images and
  environment variable names. Neither call's error text is quoted.
  `app_logs` reads the recent output of one application's containers, one
  entry per container with its service name, id, image and state. It is the
  catalog's first read over an event source: `app.container_log_follow` sends
  the last lines and then keeps following, so each container is read until it
  goes quiet or a ceiling passes, and a container that sent nothing in time is
  reported as that rather than as an empty log. Lines are bounded per container
  and per line, and `truncated` says when either bound or the ceiling cut the
  answer short.
  `container_list` and the three container power tools are the first family
  written against the client's `ops` layer rather than `api.call`, because every
  one of these operations changes SHAPE between API versions and not just
  name — incus's `virt.instance.*` on TrueNAS 25.10 and `container.*` on 27
  and later: a query that moves method, a start that stops being a job, a
  restart that has no method at all on 27 and later and is composed from a stop
  and a start. What `ops` does not absorb is reported rather than hidden: the
  negotiated version is in every result and every plan, because two versions
  populate different fields of one container row and `force` reaches a different
  parameter on each. `container_delete` is deliberately absent — its `recursive`
  option destroys the container's dataset, its snapshots and clones of them
  wherever they live, which is the irreversible composition the catalog rejects
  at registration.
- **System registry** — 1..N named systems, each owning its own
  `@truenas/api-client` instance and credentials; `systems` selector
  (name / list / `all`, defaulting when one system is registered). A mutating
  tool marked `singleSystem` takes exactly one system per call and refuses
  `all` and a list naming more than one. That is every tool that names its
  target by something meaning a different object on each system (a record id,
  a job id, a disk, a VM, a container, an app) and every disruptive one
  (`system_reboot`, `system_update_apply`, `boot_environment_activate`,
  `service_control`, `dataset_rename`, `dataset_set_permissions`, the app power and version tools,
  `pool_create`). A plan over more than one system says how many it changes.
  `connectSystems` fails if any system fails to connect;
  `connectAvailableSystems` registers each one that fails as unavailable
  instead, with the reason (API key cut out), and a call aimed at it answers
  with that reason as its per-system error. The reason names the cause and
  what to check: a host that does not resolve, a refused or unanswered
  connection, a certificate that fails verification, a rejected API key, or a
  host value that is not a bare host[:port] (`hostProblem`, which is checked
  before connecting). `SystemRegistry.reconnect`, which the executor runs
  before every call, tries a system that is not connected again (one that
  failed to connect, or whose client lost its session) at most once every 30
  seconds and for at most 10, reading a connected one's state from its client
  without a request; in between, the call answers with the last reason and
  when connecting was last tried.
- **Multi-system fan-out** — concurrent per-system execution with structured
  per-system results; partial failure is data, not an exception.
- **Plan/confirm** — mutating tools are two-phase: phase one returns a plan
  (the exact API calls to be made), phase two executes only with a single-use,
  expiring confirmation token bound to the plan's tool + arguments + targets.
  Exercised end to end by `snapshots_create`, `alerts_dismiss` and
  `alerts_restore`. Each step carries the full `description` of its call, and
  on `pool_create`, `dataset_create`, `dataset_set_permissions`, `apps_pool_set`, `user_create`,
  `smb_share_create`, `service_control` and `service_set_start_on_boot` also a
  one-line `summary`, a `caution` where there is one, and a `kind` of `check`
  or `change`, for an approval card to show first. A host falls back to the
  `description` where a step has no `summary`.
- **Bounded file content** — an optional `SystemHandle.files` reader giving a
  tool the last N lines of a path on one system, over `core.download` and an
  adapter-supplied `ContentFetcher`. The line and byte bounds are enforced on
  this side, and the minted download URL never reaches a tool. Absent unless
  `connectSystems` is given a `ContentReaderFactory`, and `vm_logs` — the one
  tool that reads through it — reports that rather than an empty log; see
  `CLAUDE.md`.
- **File transfers** — an optional `SystemHandle.transfers` giving a tool a
  way to put a file onto one system from a URL, in the background, with a
  bounded watch. Absent unless `connectSystems` is given a
  `FileTransfererFactory`; `iso_download` and `iso_download_status` say so
  rather than plan. The factory never gets the API key.
- **VM serial consoles** — an optional `SystemHandle.consoles` seam that
  attaches to a libvirt VM's serial console over the middleware's
  `/websocket/shell/` endpoint, with a one-shot `auth.generate_token` token
  sent in the first frame and an adapter-supplied `ConsoleSocketOpener`. The
  byte bound is enforced on this side, and the token never reaches a tool.
  Absent unless `connectSystems` is given a `ConsoleFactory`, and
  `vm_console_read` and `vm_console_write` report that. `vm_console_write`
  sends printable text and named keys as one binary frame over the same attach,
  or, with `key_delay_ms`, one frame per key that far apart;
  its plan states the exact bytes, and since a tool's arguments are recorded
  verbatim in the audit trail, its description says never to type a password
  that must stay secret through it. `keepConsoles` wraps a seam so
  `vm_console_read` can keep a console attached in the background (`keep`)
  and read its last 64 KiB from a cursor (`since`), reporting what the bound
  dropped; nothing is sent through a kept attach.
- **Stubs** — role mapping (always Full), audit sinks (console/noop).

## Usage sketch

```ts
import {
  ConfirmationService, SystemRegistry, ToolExecutor,
  connectSystems, createDefaultCatalog,
} from '@truenas/mcp-base';

const registry = new SystemRegistry();
await connectSystems(registry, credentialProvider); // adapter-supplied

const confirmations = new ConfirmationService();
const executor = new ToolExecutor({
  catalog: createDefaultCatalog(),
  registry,
  confirmations,
});

const outcome = await executor.execute('storage_pool_status', { systems: 'all' });
```

For mutating tools the first call returns `{ type: 'PLAN', plan }`; after the
user approves, the adapter mints a token with `confirmations.mint(outcome.key)`
and the tool is called again with `confirmation_token`.
`confirmations.expiresAt(token)` reads when a pending token expires.

> **Adapter contract:** `mint` must only ever be called from the adapter's
> `ConfirmationGate` implementation, after a real user approval in the host
> UI. The core cannot enforce this boundary — an adapter that mints anywhere
> else removes the human from the loop.

## Development

```bash
corepack enable          # once, to enable Yarn 4
yarn install
yarn build               # bundle to dist/ (ESM + CJS + .d.ts) via tsup
yarn typecheck           # tsc --noEmit
yarn test                # vitest
yarn lint                # eslint
```

### Smoke test against a live system

```bash
TRUENAS_HOST=nas.local TRUENAS_USERNAME=admin TRUENAS_API_KEY=... yarn smoke
# or, script-only convenience (the core itself is API-key only):
TRUENAS_HOST=nas.local TRUENAS_USERNAME=admin TRUENAS_PASSWORD=... yarn smoke
```

Set `SMOKE_SNAPSHOT_DATASET=tank/some/dataset` to also exercise the
plan/confirm flow (creates a real snapshot). Self-signed certificates need
`NODE_TLS_REJECT_UNAUTHORIZED=0`.
