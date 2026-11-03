import type { MutatingTool, PlanStep } from '@/catalog/tool';
import { Role } from '@/interfaces';
import { createDefaultCatalog } from '@/tools/index';

/**
 * Holds every plan the specs make to the approval-card fields of
 * truenas-mcp#54. Registered in `vitest.config.ts` as a setup file, so it wraps
 * `plan` on the catalog's own tool objects before any spec imports them: a plan
 * a spec makes that breaks a rule below rejects, naming the step.
 *
 * Every step of a tool not in {@link WITHOUT_SUMMARY} needs a one-line
 * `summary` and a `kind`. Every step of any tool whose `description` states an
 * erase needs a `caution`.
 */

/**
 * The mutating tools whose steps still lack a `summary`. It only shrinks: a new
 * tool is written with summaries, and a tool leaves the list once all its steps
 * carry one. When it is empty, `summary` and `kind` become required on
 * `PlanStep` and this list goes.
 */
export const WITHOUT_SUMMARY: readonly string[] = [
  'alert_class_set',
  'alerts_dismiss',
  'alerts_restore',
  'app_install',
  'app_rollback',
  'app_start',
  'app_stop',
  'app_upgrade',
  'automated_task_set_enabled',
  'boot_environment_activate',
  'certificate_csr_create',
  'cloudsync_run',
  'container_restart',
  'container_start',
  'container_stop',
  'dataset_rename',
  'dataset_set_property',
  'dataset_set_quota',
  'disk_identify',
  'group_create',
  'iscsi_target_create',
  'iscsi_target_update',
  'job_abort',
  'nfs_share_create',
  'nfs_share_update',
  'nvmeof_subsystem_create',
  'nvmeof_subsystem_update',
  'pool_device_set_online',
  'pool_scrub_run',
  'pool_scrub_task_create',
  'pool_scrub_task_update',
  'replication_run',
  'scheduled_task_set_enabled',
  'scheduled_task_set_schedule',
  'share_set_enabled',
  'smb_share_update',
  'snapshot_clone',
  'snapshot_set_hold',
  'snapshot_task_create',
  'snapshot_task_run',
  'snapshots_create',
  'system_reboot',
  'system_update_apply',
  'user_set_locked',
  'user_update',
  'vm_clone',
  'vm_create',
  'vm_disk_image_import',
  'vm_restart',
  'vm_start',
  'vm_stop',
  'vm_update',
];

const ERASE = /\berase/i;

/** What is wrong with one tool's plan as an approval card shows it; empty where nothing is. */
export function cardProblems(tool: string, steps: readonly PlanStep[]): string[] {
  const problems: string[] = [];
  const summarised = !WITHOUT_SUMMARY.includes(tool);
  steps.forEach((step, index) => {
    const at = `${tool} step ${index + 1} (${step.method})`;
    if (ERASE.test(step.description) && !step.caution) problems.push(`${at} states an erase and has no caution`);
    if (step.caution?.includes('\n')) problems.push(`${at} has a caution of more than one line`);
    if (!summarised) return;
    if (!step.summary) problems.push(`${at} has no summary`);
    else if (step.summary.includes('\n')) problems.push(`${at} has a summary of more than one line`);
    if (step.kind === undefined) problems.push(`${at} has no kind`);
  });
  return problems;
}

/** Every mutating tool the default catalog registers, as the objects the specs import. */
export function mutatingTools(): MutatingTool[] {
  const catalog = createDefaultCatalog();
  return catalog
    .list(Role.Full)
    .filter((tool) => tool.mutating)
    .map((tool) => catalog.get(tool.name) as MutatingTool);
}

const CHECKED = Symbol('plan-summaries');

/** Whether a tool's `plan` is wrapped by this file. */
export function isChecked(tool: MutatingTool): boolean {
  return CHECKED in tool.plan;
}

for (const tool of mutatingTools()) {
  if (isChecked(tool)) continue;
  const plan = tool.plan.bind(tool);
  tool.plan = Object.assign(
    async (...args: Parameters<MutatingTool['plan']>) => {
      const steps = await plan(...args);
      const problems = cardProblems(tool.name, steps);
      if (problems.length > 0) throw new Error(`Plan fails the approval-card rules: ${problems.join('; ')}`);
      return steps;
    },
    { [CHECKED]: true },
  );
}
