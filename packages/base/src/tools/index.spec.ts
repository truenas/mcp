import { describe, expect, it } from 'vitest';
import { TrueNasApiClient } from '@truenas/api-client';
import { SystemHandle } from '@/catalog/tool';
import { ConfirmationService } from '@/execution/confirmation';
import { ToolExecutor } from '@/execution/executor';
import { Role } from '@/interfaces';
import { SystemRegistry } from '@/registry/system-registry';
import { createDefaultCatalog } from '@/tools/index';
import { cardProblems, isChecked, mutatingTools, WITHOUT_SUMMARY } from '@/testing/plan-summaries';
import {
  DESCRIPTION_BUDGET,
  OVER_BUDGET,
  TOOLS_LIST_CHARS,
  TOOLS_LIST_SLACK,
} from '@/testing/catalog-budget';

describe('the size of tools/list (truenas-mcp#66)', () => {
  const advertised = createDefaultCatalog().list(Role.Full);

  it('holds every description to the budget, or to its recorded length while over it', () => {
    const over = advertised
      .filter((tool) => tool.description.length > (OVER_BUDGET[tool.name] ?? DESCRIPTION_BUDGET))
      .map((tool) => `${tool.name}: ${tool.description.length}`);
    expect(over, `over budget; the limit is ${DESCRIPTION_BUDGET} characters`).toEqual([]);
  });

  it('lists only registered tools still over the budget, in order', () => {
    const lengths = new Map(advertised.map((tool) => [tool.name, tool.description.length]));
    const names = Object.keys(OVER_BUDGET);
    expect(names.filter((name) => (lengths.get(name) ?? 0) <= DESCRIPTION_BUDGET)).toEqual([]);
    expect(names).toEqual([...names].sort());
  });

  it('records the size of the list', () => {
    const size = JSON.stringify(advertised).length;
    expect(size, 'the list grew: raise TOOLS_LIST_CHARS to this').toBeLessThanOrEqual(TOOLS_LIST_CHARS);
    expect(size, 'the list shrank: lower TOOLS_LIST_CHARS to this').toBeGreaterThan(
      TOOLS_LIST_CHARS - TOOLS_LIST_SLACK,
    );
  });
});

describe('plan steps as an approval card shows them (truenas-mcp#54)', () => {
  it('checks every mutating tool the catalog registers', () => {
    expect(mutatingTools().length).toBeGreaterThan(0);
    expect(mutatingTools().filter((tool) => !isChecked(tool)).map((tool) => tool.name)).toEqual([]);
  });

  it('lists only mutating tools as still lacking a summary, in order', () => {
    const names = mutatingTools().map((tool) => tool.name);
    expect(WITHOUT_SUMMARY.filter((name) => !names.includes(name))).toEqual([]);
    expect([...WITHOUT_SUMMARY]).toEqual([...WITHOUT_SUMMARY].sort());
  });

  it('refuses a step without a summary or kind, unless its tool is listed', () => {
    const bare = { method: 'x.update', params: [], description: 'Update x.' };
    expect(cardProblems('pool_create', [bare])).toEqual([
      'pool_create step 1 (x.update) has no summary',
      'pool_create step 1 (x.update) has no kind',
    ]);
    expect(cardProblems(WITHOUT_SUMMARY[0], [bare])).toEqual([]);
  });

  it('refuses a summary or caution of more than one line', () => {
    const step = { method: 'x.update', params: [], description: 'Update x.', kind: 'change' as const };
    expect(cardProblems('pool_create', [{ ...step, summary: 'Update\nx', caution: 'Stops\ny' }])).toEqual([
      'pool_create step 1 (x.update) has a caution of more than one line',
      'pool_create step 1 (x.update) has a summary of more than one line',
    ]);
  });

  it('refuses a step stating an erase without a caution, listed or not', () => {
    const erase = { method: 'x.wipe', params: [], description: 'THIS ERASES disk sdb.' };
    expect(cardProblems(WITHOUT_SUMMARY[0], [erase])).toEqual([
      `${WITHOUT_SUMMARY[0]} step 1 (x.wipe) states an erase and has no caution`,
    ]);
    expect(cardProblems(WITHOUT_SUMMARY[0], [{ ...erase, caution: 'Erases everything on sdb' }])).toEqual([]);
  });
});

describe('tools that run on one system per call (truenas-mcp#73)', () => {
  // Disruptive or destructive in effect, or naming their target by something
  // that means a different object on every system: a record id, a job id, a
  // disk, an app or a VM.
  const ONE_SYSTEM = [
    'app_rollback',
    'app_start',
    'app_stop',
    'app_upgrade',
    'automated_task_set_enabled',
    'boot_environment_activate',
    'cloudsync_run',
    'container_restart',
    'container_start',
    'container_stop',
    'dataset_rename',
    'dataset_set_permissions',
    'disk_identify',
    'iscsi_target_update',
    'iso_download',
    'job_abort',
    'nfs_share_update',
    'nvmeof_subsystem_update',
    'pool_create',
    'pool_device_set_online',
    'pool_scrub_task_update',
    'replication_run',
    'scheduled_task_set_enabled',
    'scheduled_task_set_schedule',
    'service_control',
    'share_set_enabled',
    'smb_share_update',
    'snapshot_task_run',
    'system_reboot',
    'system_update_apply',
    'user_set_locked',
    'user_update',
    'vm_clone',
    'vm_console_write',
    'vm_device_add',
    'vm_device_detach',
    'vm_device_order_set',
    'vm_device_update',
    'vm_restart',
    'vm_start',
    'vm_stop',
    'vm_update',
  ];

  it('marks exactly these tools', () => {
    const marked = mutatingTools()
      .filter((tool) => tool.singleSystem === true)
      .map((tool) => tool.name)
      .sort();
    expect(marked).toEqual(ONE_SYSTEM);
  });

  it.each([['all'], [['a', 'b']]])('refuses system_reboot aimed at %j before planning', async (systems) => {
    const registry = new SystemRegistry();
    for (const name of ['a', 'b']) {
      registry.add({ name, client: {} as TrueNasApiClient } as SystemHandle);
    }
    const executor = new ToolExecutor({
      catalog: createDefaultCatalog(),
      registry,
      confirmations: new ConfirmationService(),
    });
    await expect(executor.execute('system_reboot', { systems, reason: 'patch' })).rejects.toThrow(
      'Tool "system_reboot" runs on one system per call',
    );
  });
});

describe('createDefaultCatalog', () => {
  it('registers the one hundred and thirty-two sketch tools', () => {
    expect(createDefaultCatalog().list(Role.Full).map((t) => t.name)).toEqual([
      'system_info',
      'system_update_status',
      'system_reboot_info',
      'audit_log_query',
      'audit_config',
      'security_config',
      'system_general_config',
      'system_ntp_status',
      'ups_config',
      'storage_pool_status',
      'storage_pool_topology',
      'storage_scrub_history',
      'pool_resilver_config',
      'pool_resilver_status',
      'pool_scrub_tasks_list',
      'boot_pool_status',
      'storage_list_datasets',
      'datasets_quota_report',
      'dataset_permissions',
      'system_dataset_config',
      'disks_list',
      'disks_temperature',
      'apps_list',
      'app_engine_status',
      'apps_update_summary',
      'app_logs',
      'app_catalog_details',
      'app_config',
      'vms_list',
      'vm_logs',
      'vm_console_read',
      'vm_devices',
      'vm_memory',
      'vm_guest_addresses',
      'iso_download_status',
      'container_list',
      'alerts_list',
      'snapshots_list',
      'replication_status',
      'replication_topology',
      'snapshot_tasks_list',
      'cloudsync_tasks_list',
      'automated_tasks_list',
      'tasks_recent_runs',
      'shares_list',
      'share_access',
      'nfs_clients',
      'smb_clients',
      'iscsi_list',
      'nvmeof_list',
      'fc_list',
      'users_list',
      'directory_services_status',
      'privileges_list',
      'network_interfaces',
      'network_config',
      'certificates_list',
      'cloud_credentials_list',
      'alert_settings',
      'reporting_utilisation',
      'reporting_disk_io',
      'reporting_space_trends',
      'reporting_app_vm_usage',
      'services_status',
      'ha_status',
      'system_health_report',
      'fleet_compliance_report',
      'fleet_health_rollup',
      'systems_connection_status',
      'snapshots_create',
      'alerts_dismiss',
      'alerts_restore',
      'scheduled_task_set_enabled',
      'scheduled_task_set_schedule',
      'cloudsync_run',
      'automated_task_set_enabled',
      'snapshot_clone',
      'snapshot_task_run',
      'snapshot_task_create',
      'replication_run',
      'snapshot_set_hold',
      'vm_start',
      'vm_stop',
      'vm_restart',
      'vm_clone',
      'service_control',
      'service_set_start_on_boot',
      'container_start',
      'container_stop',
      'container_restart',
      'pool_scrub_task_create',
      'pool_scrub_task_update',
      'pool_scrub_run',
      'share_set_enabled',
      'smb_share_create',
      'smb_share_update',
      'nfs_share_create',
      'nfs_share_update',
      'iscsi_target_create',
      'iscsi_target_update',
      'nvmeof_subsystem_create',
      'nvmeof_subsystem_update',
      'user_create',
      'user_set_locked',
      'group_create',
      'user_update',
      'dataset_set_quota',
      'pool_device_set_online',
      'dataset_set_property',
      'dataset_create',
      'dataset_rename',
      'dataset_set_permissions',
      'disk_identify',
      'certificate_csr_create',
      'alert_class_set',
      'app_upgrade',
      'app_rollback',
      'app_start',
      'app_stop',
      'apps_pool_set',
      'app_install',
      'vm_create',
      'vm_disk_image_import',
      'vm_update',
      'vm_device_order_set',
      'vm_device_add',
      'vm_device_update',
      'vm_device_detach',
      'vm_console_write',
      'iso_download',
      'system_update_apply',
      'boot_environment_activate',
      'system_reboot',
      'job_abort',
      'pool_create',
    ]);
  });

  it('advertises system_update_apply, boot_environment_activate, system_reboot and job_abort to a full-access credential only', () => {
    for (const name of ['system_update_apply', 'boot_environment_activate', 'system_reboot', 'job_abort']) {
      expect(createDefaultCatalog().list(Role.Full).map((t) => t.name)).toContain(name);
      expect(createDefaultCatalog().list(Role.Sharing).map((t) => t.name)).not.toContain(name);
      expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).not.toContain(name);
    }
  });

  it('advertises pool_create to a full-access credential only', () => {
    expect(createDefaultCatalog().list(Role.Full).map((t) => t.name)).toContain('pool_create');
    expect(createDefaultCatalog().list(Role.Sharing).map((t) => t.name)).not.toContain('pool_create');
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).not.toContain('pool_create');
  });

  it('advertises vm_create, vm_disk_image_import, vm_update, vm_device_order_set and iso_download to a full-access credential only', () => {
    for (const name of ['vm_create', 'vm_disk_image_import', 'vm_update', 'vm_device_order_set', 'iso_download']) {
      expect(createDefaultCatalog().list(Role.Full).map((t) => t.name)).toContain(name);
      expect(createDefaultCatalog().list(Role.Sharing).map((t) => t.name)).not.toContain(name);
      expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).not.toContain(name);
    }
  });

  it('advertises vm_device_add, vm_device_update and vm_device_detach to a full-access credential only', () => {
    for (const name of ['vm_device_add', 'vm_device_update', 'vm_device_detach']) {
      expect(createDefaultCatalog().list(Role.Full).map((t) => t.name)).toContain(name);
      expect(createDefaultCatalog().list(Role.Sharing).map((t) => t.name)).not.toContain(name);
      expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).not.toContain(name);
    }
  });

  it('advertises pool_device_set_online, disk_identify, certificate_csr_create and alert_class_set to a full-access credential only', () => {
    for (const name of ['pool_device_set_online', 'disk_identify', 'certificate_csr_create', 'alert_class_set']) {
      expect(createDefaultCatalog().list(Role.Full).map((t) => t.name)).toContain(name);
      expect(createDefaultCatalog().list(Role.Sharing).map((t) => t.name)).not.toContain(name);
      expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).not.toContain(name);
    }
  });

  it('advertises app_upgrade, app_rollback, app_start, app_stop, apps_pool_set and app_install to a full-access credential only', () => {
    for (const name of ['app_upgrade', 'app_rollback', 'app_start', 'app_stop', 'apps_pool_set', 'app_install']) {
      expect(createDefaultCatalog().list(Role.Full).map((t) => t.name)).toContain(name);
      expect(createDefaultCatalog().list(Role.Sharing).map((t) => t.name)).not.toContain(name);
      expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).not.toContain(name);
    }
  });

  it('advertises user_create, user_set_locked, group_create and user_update to a full-access credential only', () => {
    for (const name of ['user_create', 'user_set_locked', 'group_create', 'user_update']) {
      expect(createDefaultCatalog().list(Role.Full).map((t) => t.name)).toContain(name);
      expect(createDefaultCatalog().list(Role.Sharing).map((t) => t.name)).not.toContain(name);
      expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).not.toContain(name);
    }
  });

  it('advertises dataset_set_quota, dataset_set_property, dataset_create, dataset_rename and dataset_set_permissions to a full-access credential only', () => {
    for (const name of [
      'dataset_set_quota',
      'dataset_set_property',
      'dataset_create',
      'dataset_rename',
      'dataset_set_permissions',
    ]) {
      expect(createDefaultCatalog().list(Role.Full).map((t) => t.name)).toContain(name);
      expect(createDefaultCatalog().list(Role.Sharing).map((t) => t.name)).not.toContain(name);
      expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).not.toContain(name);
    }
  });

  it('advertises the SMB, NFS, iSCSI target and NVMe-oF subsystem mutations to a sharing credential, and not to a read-only one', () => {
    const sharing = createDefaultCatalog().list(Role.Sharing).map((t) => t.name);
    const readOnly = createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name);
    for (const name of [
      'smb_share_create',
      'smb_share_update',
      'nfs_share_create',
      'nfs_share_update',
      'iscsi_target_create',
      'iscsi_target_update',
      'nvmeof_subsystem_create',
      'nvmeof_subsystem_update',
    ]) {
      expect(sharing).toContain(name);
      expect(readOnly).not.toContain(name);
    }
  });

  it('advertises share_set_enabled to a sharing credential, and not to a read-only one', () => {
    // The first mutating tool at the `Sharing` tier: a sharing-admin credential
    // reaches it without being given full access.
    expect(createDefaultCatalog().list(Role.Sharing).map((t) => t.name)).toContain(
      'share_set_enabled',
    );
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).not.toContain(
      'share_set_enabled',
    );
  });

  it('advertises pool_scrub_tasks_list to a read-only credential, and not the scrub mutations', () => {
    const readOnly = createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name);
    expect(readOnly).toContain('pool_scrub_tasks_list');
    expect(readOnly).not.toContain('pool_scrub_task_create');
    expect(readOnly).not.toContain('pool_scrub_task_update');
    expect(readOnly).not.toContain('pool_scrub_run');
  });

  it('does not advertise the container power tools to a read-only credential', () => {
    const readOnly = createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name);
    expect(readOnly).not.toContain('container_start');
    expect(readOnly).not.toContain('container_stop');
    expect(readOnly).not.toContain('container_restart');
  });

  it('advertises container_list to a read-only credential, and only it', () => {
    const readOnly = createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name);
    expect(readOnly.filter((name) => name.startsWith('container_'))).toEqual(['container_list']);
  });

  it('does not advertise the mutating alert pair to a read-only credential', () => {
    const readOnly = createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name);
    expect(readOnly).not.toContain('alerts_dismiss');
    expect(readOnly).not.toContain('alerts_restore');
  });

  it('does not advertise scheduled_task_set_enabled to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).not.toContain(
      'scheduled_task_set_enabled',
    );
  });

  it('does not advertise scheduled_task_set_schedule to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).not.toContain(
      'scheduled_task_set_schedule',
    );
  });

  it('does not advertise cloudsync_run to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).not.toContain(
      'cloudsync_run',
    );
  });

  it('does not advertise automated_task_set_enabled to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).not.toContain(
      'automated_task_set_enabled',
    );
  });

  it('does not advertise snapshot_clone to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).not.toContain(
      'snapshot_clone',
    );
  });

  it('does not advertise snapshot_task_run to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).not.toContain(
      'snapshot_task_run',
    );
  });

  it('advertises snapshot_task_create to a full-access credential only', () => {
    expect(createDefaultCatalog().list(Role.Full).map((t) => t.name)).toContain('snapshot_task_create');
    expect(createDefaultCatalog().list(Role.Sharing).map((t) => t.name)).not.toContain('snapshot_task_create');
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).not.toContain('snapshot_task_create');
  });

  it('does not advertise replication_run to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).not.toContain(
      'replication_run',
    );
  });

  it('does not advertise snapshot_set_hold to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).not.toContain(
      'snapshot_set_hold',
    );
  });

  it('does not advertise the VM power tools to a read-only credential', () => {
    const readOnly = createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name);
    expect(readOnly).not.toContain('vm_start');
    expect(readOnly).not.toContain('vm_stop');
    expect(readOnly).not.toContain('vm_restart');
  });

  it('does not advertise vm_clone to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).not.toContain('vm_clone');
  });

  it('advertises vm_clone to a full-access credential', () => {
    expect(createDefaultCatalog().list(Role.Full).map((t) => t.name)).toContain('vm_clone');
  });

  it('does not advertise service_control to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).not.toContain(
      'service_control',
    );
  });

  it('advertises service_set_start_on_boot to a full-access credential only', () => {
    expect(createDefaultCatalog().list(Role.Full).map((t) => t.name)).toContain('service_set_start_on_boot');
    expect(createDefaultCatalog().list(Role.Sharing).map((t) => t.name)).not.toContain('service_set_start_on_boot');
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).not.toContain('service_set_start_on_boot');
  });

  it('advertises fleet_health_rollup to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'fleet_health_rollup',
    );
  });

  it('advertises audit_config to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain('audit_config');
  });

  it('advertises fleet_compliance_report to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'fleet_compliance_report',
    );
  });

  it('advertises system_health_report to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'system_health_report',
    );
  });

  it('advertises ha_status to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain('ha_status');
  });

  it('advertises reporting_utilisation to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'reporting_utilisation',
    );
  });

  it('advertises reporting_disk_io to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'reporting_disk_io',
    );
  });

  it('advertises reporting_space_trends to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'reporting_space_trends',
    );
  });

  it('advertises reporting_app_vm_usage to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'reporting_app_vm_usage',
    );
  });

  it('advertises system_update_status to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'system_update_status',
    );
  });

  it('advertises audit_log_query to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'audit_log_query',
    );
  });

  it('advertises alert_settings to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'alert_settings',
    );
  });

  it('advertises cloud_credentials_list to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'cloud_credentials_list',
    );
  });

  it('advertises certificates_list to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'certificates_list',
    );
  });

  it('advertises alerts_list to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain('alerts_list');
  });

  it('advertises disks_list to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain('disks_list');
  });

  it('advertises disks_temperature to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'disks_temperature',
    );
  });

  it('advertises vms_list to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain('vms_list');
  });

  it('advertises vm_devices to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain('vm_devices');
  });

  it('advertises vm_logs to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain('vm_logs');
  });

  it('advertises vm_console_read to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain('vm_console_read');
  });

  it('advertises vm_console_write to a full-access credential only', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).not.toContain('vm_console_write');
    expect(createDefaultCatalog().list(Role.Full).map((t) => t.name)).toContain('vm_console_write');
  });

  it('advertises app_logs to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain('app_logs');
  });

  it('advertises app_config to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain('app_config');
  });

  it('advertises app_catalog_details to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain('app_catalog_details');
  });

  it('advertises apps_list to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain('apps_list');
  });

  it('advertises app_engine_status to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'app_engine_status',
    );
  });

  it('advertises apps_update_summary to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'apps_update_summary',
    );
  });

  it('advertises storage_pool_topology to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'storage_pool_topology',
    );
  });

  it('advertises storage_scrub_history to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'storage_scrub_history',
    );
  });

  it('advertises pool_resilver_status to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'pool_resilver_status',
    );
  });

  it('advertises datasets_quota_report to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'datasets_quota_report',
    );
  });

  it('advertises dataset_permissions to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'dataset_permissions',
    );
  });

  it('advertises snapshots_list to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'snapshots_list',
    );
  });

  it('advertises replication_status to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'replication_status',
    );
  });

  it('advertises replication_topology to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'replication_topology',
    );
  });

  it('advertises snapshot_tasks_list to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'snapshot_tasks_list',
    );
  });

  it('advertises cloudsync_tasks_list to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'cloudsync_tasks_list',
    );
  });

  it('advertises tasks_recent_runs to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'tasks_recent_runs',
    );
  });

  it('advertises shares_list to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain('shares_list');
  });

  it('advertises share_access to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain('share_access');
  });

  it('advertises iscsi_list to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain('iscsi_list');
  });

  it('advertises nvmeof_list to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain('nvmeof_list');
  });

  it('advertises users_list to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain('users_list');
  });

  it('advertises directory_services_status to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'directory_services_status',
    );
  });

  it('advertises network_interfaces to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'network_interfaces',
    );
  });

  it('advertises network_config to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'network_config',
    );
  });

  it('advertises services_status to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'services_status',
    );
  });

  it('advertises system_reboot_info to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'system_reboot_info',
    );
  });

  it('advertises boot_pool_status to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'boot_pool_status',
    );
  });

  it('advertises security_config to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'security_config',
    );
  });

  it('advertises automated_tasks_list to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'automated_tasks_list',
    );
  });

  it('advertises nfs_clients to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain('nfs_clients');
  });

  it('advertises smb_clients to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain('smb_clients');
  });

  it('advertises system_general_config to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'system_general_config',
    );
  });

  it('advertises system_ntp_status to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'system_ntp_status',
    );
  });

  it('advertises ups_config to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain('ups_config');
  });

  it('advertises privileges_list to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'privileges_list',
    );
  });

  it('advertises fc_list to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain('fc_list');
  });

  it('advertises system_dataset_config to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'system_dataset_config',
    );
  });

  it('advertises systems_connection_status to a read-only credential', () => {
    expect(createDefaultCatalog().list(Role.ReadOnly).map((t) => t.name)).toContain(
      'systems_connection_status',
    );
  });
});
