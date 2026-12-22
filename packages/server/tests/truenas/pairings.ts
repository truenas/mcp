/**
 * How an agent confirms each mutating tool's change: the read tool that shows
 * it, and the field that proves it; or `unreadable`, with why, which is a gap
 * in the catalog rather than in the tests. A journey reads its change back
 * through this table (journey.ts). pairings.spec.ts, in `yarn test`, fails
 * when a mutating tool in the catalog has no entry, so a new tool cannot land
 * without deciding how an agent sees its work, or without a tier-4 spec that
 * calls it unless `UNTESTED` says why.
 *
 * `field` is `<list>[].<field>`: the list in the read tool's value (empty for
 * the value itself), and the field of the changed row. Where the field alone
 * cannot find the row, as for an update, `key` names the field that does.
 * Without `[]` the value is itself the one row. `needs` are the capabilities
 * a system must have for the change to be made at all (truenas-mcp#115).
 * This file needs no system.
 */

/** The capability names of tier 4 (truenas-mcp#115). */
export type Need =
  | 'appliance'
  | 'pool'
  | 'virtualization'
  | 'ha'
  | 'nvmeof'
  | 'egress'
  | 'containers'
  | 'older-app-version';

export interface Readable {
  read: string;
  field: string;
  key?: string;
  needs: readonly Need[];
  /** What the read tool does not show of the change, or how else to read it. */
  note?: string;
}

export interface Unreadable {
  unreadable: string;
  needs: readonly Need[];
}

export type Pairing = Readable | Unreadable;

const POOL: readonly Need[] = ['pool'];
const VM: readonly Need[] = ['virtualization', 'pool'];
const APP: readonly Need[] = ['pool', 'egress'];
// A container is made from an image the system downloads, through container.*; it is not a guest of the hypervisor.
const CONTAINER: readonly Need[] = ['pool', 'egress', 'containers'];

export const PAIRINGS: Record<string, Pairing> = {
  snapshots_create: { read: 'snapshots_list', field: 'snapshots[].name', needs: POOL },
  snapshot_clone: { read: 'storage_list_datasets', field: '[].id', needs: POOL },
  snapshot_set_hold: {
    read: 'snapshots_list',
    field: 'snapshots[].held',
    key: 'name',
    needs: POOL,
    note: 'read with report_held: true; it reports the truenas hold tag only',
  },
  alerts_dismiss: { read: 'alerts_list', field: '[].dismissed', key: 'uuid', needs: [] },
  alerts_restore: { read: 'alerts_list', field: '[].dismissed', key: 'uuid', needs: [] },
  alert_class_set: { read: 'alert_settings', field: 'class_overrides[].level', key: 'class', needs: [] },
  scheduled_task_set_enabled: {
    read: 'snapshot_tasks_list',
    field: '[].enabled',
    key: 'id',
    needs: POOL,
    note: 'for a periodic snapshot task; other kinds read through cloudsync_tasks_list, replication_status and automated_tasks_list',
  },
  scheduled_task_set_schedule: {
    read: 'snapshot_tasks_list',
    field: '[].schedule',
    key: 'id',
    needs: POOL,
    note: "for a periodic snapshot task; a replication task's schedule is unreadable, replication_status has none",
  },
  snapshot_task_create: { read: 'snapshot_tasks_list', field: '[].id', needs: POOL },
  snapshot_task_run: {
    read: 'tasks_recent_runs',
    field: '[].state',
    key: 'id',
    needs: POOL,
    note: 'the job by its id; the snapshot it took is in snapshots_list',
  },
  cloudsync_run: { read: 'cloudsync_tasks_list', field: '[].state', key: 'id', needs: ['egress'] },
  replication_run: { read: 'replication_status', field: '[].state', key: 'id', needs: POOL },
  automated_task_set_enabled: {
    read: 'automated_tasks_list',
    field: 'init_shutdown_scripts.entries[].enabled',
    key: 'id',
    needs: [],
  },
  job_abort: { read: 'tasks_recent_runs', field: '[].state', key: 'id', needs: POOL },
  service_control: { read: 'services_status', field: '[].state', key: 'service', needs: [] },
  service_set_start_on_boot: { read: 'services_status', field: '[].start_on_boot', key: 'service', needs: [] },
  vm_create: { read: 'vms_list', field: 'vms[].name', needs: VM },
  vm_clone: { read: 'vms_list', field: 'vms[].name', needs: VM },
  vm_update: {
    read: 'vms_list',
    field: 'vms[].vcpus',
    key: 'id',
    needs: VM,
    note: 'also memory_bytes, cpu_mode, cpu_model and autostart',
  },
  vm_device_order_set: { read: 'vm_devices', field: 'devices[].order', key: 'id', needs: VM },
  vm_device_add: { read: 'vm_devices', field: 'devices[].id', needs: VM },
  vm_device_update: {
    read: 'vm_devices',
    field: 'devices[].attributes',
    key: 'id',
    needs: VM,
    note: "a CD-ROM's path, or a NIC's nic_attach, type and mac",
  },
  vm_device_detach: {
    read: 'vm_devices',
    field: 'devices[].id',
    needs: VM,
    note: 'the device is no longer listed; a zvol left behind is in storage_list_datasets',
  },
  vm_start: { read: 'vms_list', field: 'vms[].state', key: 'id', needs: VM },
  vm_stop: { read: 'vms_list', field: 'vms[].state', key: 'id', needs: VM },
  vm_restart: {
    read: 'vms_list',
    field: 'vms[].state',
    key: 'id',
    needs: VM,
    note: 'a restarted VM is RUNNING as before; tasks_recent_runs shows the vm.restart job',
  },
  vm_console_write: {
    read: 'vm_console_read',
    field: 'output',
    needs: VM,
    note: 'what the guest printed afterwards, if anything; the write returns the same output itself',
  },
  vm_disk_image_import: {
    read: 'storage_list_datasets',
    field: '[].id',
    needs: POOL,
    note: "the zvol; whether the conversion succeeded is only its job's state in tasks_recent_runs",
  },
  iso_download: {
    read: 'iso_download_status',
    field: 'transfers[].path',
    needs: POOL,
    note: "in the session that started it, the server's own record; file_size_bytes is the system's stat of the path",
  },
  container_start: { read: 'container_list', field: 'containers[].status', key: 'id', needs: CONTAINER },
  container_stop: { read: 'container_list', field: 'containers[].status', key: 'id', needs: CONTAINER },
  container_restart: {
    read: 'container_list',
    field: 'containers[].status',
    key: 'id',
    needs: CONTAINER,
    note: 'a restarted container is RUNNING as before',
  },
  pool_create: { read: 'storage_pool_topology', field: '[].name', needs: POOL },
  pool_device_set_online: {
    read: 'storage_pool_topology',
    field: '[].vdevs',
    key: 'name',
    needs: POOL,
    note: 'the device status, matched on disk, on a pool with redundancy',
  },
  pool_scrub_run: { read: 'storage_scrub_history', field: '[].state', key: 'pool', needs: POOL },
  pool_scrub_task_create: { read: 'pool_scrub_tasks_list', field: '[].id', needs: POOL },
  pool_scrub_task_update: { read: 'pool_scrub_tasks_list', field: '[].schedule', key: 'id', needs: POOL },
  dataset_create: { read: 'storage_list_datasets', field: '[].id', needs: POOL },
  dataset_rename: { read: 'storage_list_datasets', field: '[].id', needs: POOL },
  dataset_set_property: {
    read: 'storage_list_datasets',
    field: '[].properties',
    key: 'id',
    needs: POOL,
    note: 'read with properties naming the property',
  },
  dataset_set_quota: { read: 'datasets_quota_report', field: '[].quota_bytes', key: 'id', needs: POOL },
  dataset_set_permissions: {
    read: 'dataset_permissions',
    field: 'dataset',
    needs: POOL,
    note: 'its ownership user, group and mode_octal; whether an ACL remains is its acl section',
  },
  share_set_enabled: { read: 'shares_list', field: 'shares[].enabled', key: 'id', needs: POOL },
  smb_share_create: {
    read: 'shares_list',
    field: 'shares[].name',
    needs: POOL,
    note: 'readonly is share_access read_only; browsable is unreadable',
  },
  smb_share_update: {
    read: 'shares_list',
    field: 'shares[].name',
    key: 'id',
    needs: POOL,
    note: 'readonly is share_access read_only; browsable is unreadable',
  },
  nfs_share_create: {
    read: 'shares_list',
    field: 'shares[].path',
    needs: POOL,
    note: 'ro, hosts, networks and the mappings are share_access; security is unreadable',
  },
  nfs_share_update: {
    read: 'shares_list',
    field: 'shares[].path',
    key: 'id',
    needs: POOL,
    note: 'ro, hosts, networks and the mappings are share_access; security is unreadable',
  },
  iscsi_target_create: {
    read: 'iscsi_list',
    field: 'targets[].name',
    needs: [],
    note: "a target's groups and auth_networks are unreadable",
  },
  iscsi_target_update: {
    read: 'iscsi_list',
    field: 'targets[].alias',
    key: 'id',
    needs: [],
    note: "a target's groups and auth_networks are unreadable",
  },
  nvmeof_subsystem_create: { read: 'nvmeof_list', field: 'subsystems[].name', needs: ['nvmeof'] },
  nvmeof_subsystem_update: {
    read: 'nvmeof_list',
    field: 'subsystems[].allow_any_host',
    key: 'id',
    needs: ['nvmeof'],
  },
  user_create: {
    read: 'users_list',
    field: 'users[].username',
    needs: [],
    note: 'home and email are unreadable',
  },
  user_update: {
    read: 'users_list',
    field: 'users[].full_name',
    key: 'id',
    needs: [],
    note: 'also shell, smb and auxiliary_groups; home is unreadable',
  },
  user_set_locked: { read: 'users_list', field: 'users[].locked', key: 'id', needs: [] },
  group_create: {
    read: 'users_list',
    field: 'groups[].name',
    needs: [],
    note: "the group's smb flag is unreadable",
  },
  certificate_csr_create: { read: 'certificates_list', field: '[].name', needs: [] },
  app_install: { read: 'apps_list', field: '[].name', needs: APP },
  app_upgrade: { read: 'apps_list', field: '[].version', key: 'name', needs: [...APP, 'older-app-version'] },
  app_rollback: { read: 'apps_list', field: '[].version', key: 'name', needs: [...APP, 'older-app-version'] },
  app_start: { read: 'apps_list', field: '[].state', key: 'name', needs: APP },
  app_stop: { read: 'apps_list', field: '[].state', key: 'name', needs: APP },
  apps_pool_set: { read: 'app_engine_status', field: 'apps_pool', needs: POOL },
  system_update_apply: {
    read: 'boot_pool_status',
    field: 'environments.entries[].active_on_reboot',
    key: 'name',
    needs: ['appliance', 'egress'],
  },
  boot_environment_activate: {
    read: 'boot_pool_status',
    field: 'environments.entries[].active_on_reboot',
    key: 'name',
    needs: ['appliance'],
  },
  system_reboot: {
    read: 'system_reboot_info',
    field: 'boot_id',
    needs: ['appliance'],
    note: "a new boot_id, against the tool's boot_id_before",
  },
  disk_identify: { read: 'disks_list', field: '[].identify_light', key: 'name', needs: [] },
};

/**
 * The mutating tools no tier-4 spec calls, each with why. pairings.spec.ts
 * fails when a mutating tool is neither called by a tier-4 spec nor here, and
 * when one here is called after all.
 */
export const UNTESTED: Record<string, string> = {};

/** The pairing's read tool, or a throw naming why there is none. */
export function readPairing(tool: string): Readable {
  const pairing = PAIRINGS[tool];
  if (pairing === undefined) {
    throw new Error(`${tool} has no entry in tests/truenas/pairings.ts`);
  }
  if ('unreadable' in pairing) {
    throw new Error(`${tool} is unreadable: ${pairing.unreadable}`);
  }
  return pairing;
}

/** The list a field's rows are in, and the field of each row; a field without `[]` has neither. */
export function splitField(field: string): { list: string[]; field: string } | null {
  const at = field.lastIndexOf('[].');
  if (at === -1) {
    return null;
  }
  const list = field.slice(0, at);
  return { list: list === '' ? [] : list.split('.'), field: field.slice(at + 3) };
}

function isRow(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The row of a read tool's value that `reads` names: the one whose `key`, or
 * the field itself, holds what `reads` gives it. Undefined where none does.
 */
export function rowShowing(
  value: unknown,
  pairing: Pick<Readable, 'field' | 'key'>,
  reads: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const split = splitField(pairing.field);
  if (split === null) {
    return isRow(value) ? value : undefined;
  }
  const key = pairing.key ?? split.field;
  if (!Object.hasOwn(reads, key)) {
    throw new Error(`what the read must show names no "${key}", the field that finds its row`);
  }
  const list = split.list.reduce<unknown>((at, name) => (isRow(at) ? at[name] : undefined), value);
  return Array.isArray(list) ? list.filter(isRow).find((row) => row[key] === reads[key]) : undefined;
}
