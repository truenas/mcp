/**
 * The size budget on what `tools/list` advertises (truenas-mcp#66), checked in
 * `src/tools/index.spec.ts` against the default catalog. Every host renders the
 * whole list into its context on every session, so its size is paid whether or
 * not a tool is called.
 */

/**
 * The most characters a tool's `description` may hold: about 500 tokens, room
 * to say what the tool does and when to choose it. How to read the result goes
 * in `resultGuidance`, which is not advertised.
 */
export const DESCRIPTION_BUDGET = 2_000;

/**
 * The descriptions that were over {@link DESCRIPTION_BUDGET} when it was set,
 * each at its length then. It only shrinks: a listed description may never be
 * longer than its recorded length, lower the number when you shorten one, and
 * it leaves the list once it fits the budget. A new tool is never added here.
 */
export const OVER_BUDGET: Readonly<Record<string, number>> = {
  alert_class_set: 2_028,
  alert_settings: 4_470,
  alerts_dismiss: 2_558,
  alerts_restore: 2_323,
  app_engine_status: 2_376,
  app_install: 2_640,
  apps_update_summary: 3_213,
  audit_config: 2_932,
  audit_log_query: 3_389,
  automated_task_set_enabled: 4_680,
  automated_tasks_list: 7_126,
  boot_pool_status: 4_347,
  certificates_list: 3_157,
  cloudsync_run: 6_344,
  cloudsync_tasks_list: 2_908,
  container_restart: 3_253,
  container_stop: 2_598,
  dataset_create: 3_229,
  dataset_rename: 2_061,
  dataset_set_property: 3_815,
  dataset_set_quota: 2_721,
  directory_services_status: 2_441,
  disks_temperature: 5_353,
  fc_list: 5_884,
  fleet_health_rollup: 4_438,
  ha_status: 2_668,
  iscsi_list: 5_712,
  job_abort: 3_265,
  network_config: 5_501,
  network_interfaces: 4_050,
  nfs_clients: 6_101,
  nvmeof_list: 8_850,
  pool_device_set_online: 2_780,
  pool_resilver_config: 4_853,
  privileges_list: 3_883,
  replication_run: 2_335,
  replication_topology: 4_514,
  reporting_app_vm_usage: 3_333,
  reporting_disk_io: 3_474,
  reporting_space_trends: 5_071,
  reporting_utilisation: 3_260,
  scheduled_task_set_enabled: 4_434,
  scheduled_task_set_schedule: 2_739,
  security_config: 7_057,
  service_control: 7_391,
  services_status: 2_656,
  share_set_enabled: 4_132,
  shares_list: 2_273,
  smb_share_create: 2_858,
  snapshot_clone: 3_075,
  snapshot_set_hold: 4_384,
  snapshot_task_run: 7_308,
  snapshots_list: 3_710,
  system_dataset_config: 4_119,
  system_general_config: 7_505,
  system_health_report: 5_342,
  system_ntp_status: 3_712,
  system_reboot_info: 2_813,
  tasks_recent_runs: 3_499,
  ups_config: 5_452,
  user_create: 2_845,
  user_update: 2_286,
  users_list: 4_526,
  vm_clone: 4_554,
  vm_create: 2_292,
  vm_devices: 5_993,
  vm_logs: 3_452,
  vm_restart: 6_379,
  vm_start: 3_944,
  vm_stop: 5_704,
  vm_update: 2_003,
  vms_list: 3_673,
};

/**
 * The length of the full-access `list()` serialized as JSON: every tool's
 * name, description, input schema and flags, close to what `tools/list` sends.
 * A change that grows the list raises this number in the same diff, so growth
 * shows in review.
 */
export const TOOLS_LIST_CHARS = 455_974;

/**
 * How far the list may fall below {@link TOOLS_LIST_CHARS} before the number
 * must be lowered, so that the recorded total stays close to the real one.
 */
export const TOOLS_LIST_SLACK = 5_000;
