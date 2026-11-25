import { beforeAll, expect, it } from 'vitest';
import { E2E_COMMAND } from './admin-tasks';
import { e2eName, quietWeekday, useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';

/**
 * Tier 4, update journeys (journey.ts) on the automated tasks
 * automated_tasks_list reports, each made disabled through the suite's
 * client and running `true` (`E2E_COMMAND`): scheduled_task_set_schedule and
 * scheduled_task_set_enabled on a cron job, read back through
 * automated_tasks_list's `cron_jobs` (the pairing's note names it for that
 * kind), and automated_task_set_enabled on a POSTINIT init/shutdown script.
 * Neither plan may repeat the command. They write nothing in the test pool but
 * skip without one, as every journey does. The same two scheduled task tools
 * then act on a disabled rsync task, deleting nothing, that would push a
 * dataset the spec makes to a module on 127.0.0.1, read back through
 * automated_tasks_list's `rsync_tasks`; it is never run, so nothing need
 * listen there. Teardown removes each.
 *
 * The `cloud_backup` kind has no journey: creating a cloud backup task
 * initialises its restic repository at the remote end, as read from the
 * TrueNAS source (unconfirmed), and the appliance has no S3-compatible
 * remote to hold one.
 */

const quiet = quietWeekday();
const FIRST = { minute: '0', hour: '3', dom: '*', month: '*', dow: quiet.dow };
const SECOND = { minute: '30', hour: '4', dom: '*', month: '*', dow: quiet.dow };
const RUNS_AS_ROOT =
  'It runs an operator\'s command as user "root"; whatever that command changes or deletes, each run ' +
  'changes or deletes, and this catalog does not read what it does.';
const ROOT_CAUTION =
  '    Caution: Runs an operator\'s command as user "root", which can change or delete anything that user can';

const DELETES_NOTHING =
  'Its delete option is off: each run deletes nothing at the destination, and overwrites files there that differ ' +
  'from the source.';

function cronJobs(field: string): { read: string; field: string; key: string } {
  return { read: 'automated_tasks_list', field: `cron_jobs.entries[].${field}`, key: 'id' };
}

function rsyncTasks(field: string): { read: string; field: string; key: string } {
  return { read: 'automated_tasks_list', field: `rsync_tasks.entries[].${field}`, key: 'id' };
}

needs('pool').describe('the scheduled task tools on a cron job of a real TrueNAS system', () => {
  const journey = useJourney();
  const description = e2eName('cron');
  let id = 0;
  journey.created({
    what: `cron job ${description}`,
    remove: (admin) => admin.deleteCronJob(description),
    exists: async (admin) => (await admin.cronJob(description)) !== null,
  });

  beforeAll(async () => {
    id = await journey.admin().createCronJob(description, FIRST);
  }, 60_000);

  it('plans a new schedule, stating what each run can change, then sends it', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'scheduled_task_set_schedule',
      args: { kind: 'cron', id, schedule: SECOND },
      planned: async (plan) => {
        expect(plan).not.toContain(E2E_COMMAND);
        expect(plan).toContain(
          `- [${SYSTEM}] Change when the cron job with description "${description}", user "root" (id ${id}) ` +
            `runs, to at 04:30, on ${quiet.name}. Only the schedule is sent. Its schedule now is at 03:00, ` +
            `on ${quiet.name}. ${RUNS_AS_ROOT}`,
        );
        expect(plan).toContain(ROOT_CAUTION);
        expect((await admin.cronJob(description))?.schedule).toMatchObject(FIRST);
      },
      through: cronJobs('schedule'),
      reads: { id, description, schedule: expect.objectContaining(SECOND) },
    });

    expect(value).toMatchObject({ kind: 'cron', id, lookup: 'FOUND', changed: true, confirmed: true });
    expect((await admin.cronJob(description))?.schedule).toMatchObject(SECOND);
  });

  it('plans switching it on, stating what each run can change, then switches it on', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'scheduled_task_set_enabled',
      args: { kind: 'cron', id, enabled: true },
      planned: async (plan) => {
        expect(plan).not.toContain(E2E_COMMAND);
        expect(plan).toContain(
          `- [${SYSTEM}] Enable the cron job with description "${description}", user "root", schedule at ` +
            `04:30, on ${quiet.name} (id ${id}). Only the enabled flag is sent. It is disabled, so this will enable ` +
            `it. ${RUNS_AS_ROOT}`,
        );
        expect(plan).toContain(ROOT_CAUTION);
        expect(await admin.cronJob(description)).toMatchObject({ id, enabled: false });
      },
      through: cronJobs('enabled'),
      reads: { id, description, enabled: true },
    });

    expect(value).toMatchObject({ previously_enabled: false, resulting_enabled: true, confirmed: true });
    expect(await admin.cronJob(description)).toMatchObject({ id, enabled: true });
  });

  it('plans switching it off, then switches it off', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'scheduled_task_set_enabled',
      args: { kind: 'cron', id, enabled: false },
      planned: async (plan) => {
        expect(plan).not.toContain(E2E_COMMAND);
        expect(plan).toContain(
          `- [${SYSTEM}] Disable the cron job with description "${description}", user "root", schedule at ` +
            `04:30, on ${quiet.name} (id ${id}). Only the enabled flag is sent. It is enabled, so this will disable it.`,
        );
        expect(plan).not.toContain('Caution:');
      },
      through: cronJobs('enabled'),
      reads: { id, enabled: false },
    });

    expect(value).toMatchObject({ previously_enabled: true, resulting_enabled: false, confirmed: true });
    expect(await admin.cronJob(description)).toMatchObject({ id, enabled: false });
  });
});

needs('pool').describe('the scheduled task tools on an rsync task of a real TrueNAS system', () => {
  const journey = useJourney();
  const dataset = `${journey.pool}/${e2eName('rsyn')}`;
  const description = e2eName('rsync');
  const label = `the rsync task with description "${description}", path "/mnt/${dataset}", direction "PUSH"`;
  let id = 0;
  journey.created({
    what: `dataset ${dataset}`,
    remove: (admin) => admin.destroyDataset(dataset),
    exists: (admin) => admin.datasetExists(dataset),
  });
  journey.created({
    what: `rsync task ${description}`,
    remove: (admin) => admin.deleteRsyncTask(description),
    exists: async (admin) => (await admin.rsyncTask(description)) !== null,
  });

  beforeAll(async () => {
    await journey.admin().createDataset(dataset);
    id = await journey.admin().createRsyncTask(description, `/mnt/${dataset}`, FIRST);
  }, 60_000);

  it('plans a new schedule, stating that each run deletes nothing, then sends it', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'scheduled_task_set_schedule',
      args: { kind: 'rsync', id, schedule: SECOND },
      planned: async (plan) => {
        expect(plan).toContain(
          `- [${SYSTEM}] Change when ${label} (id ${id}) runs, to at 04:30, on ${quiet.name}. Only the schedule ` +
            `is sent. Its schedule now is at 03:00, on ${quiet.name}. ${DELETES_NOTHING}`,
        );
        expect(plan).not.toContain('Caution:');
        expect((await admin.rsyncTask(description))?.schedule).toMatchObject(FIRST);
      },
      through: rsyncTasks('schedule'),
      reads: { id, description, schedule: expect.objectContaining(SECOND) },
    });

    expect(value).toMatchObject({ kind: 'rsync', id, lookup: 'FOUND', changed: true, confirmed: true });
    expect((await admin.rsyncTask(description))?.schedule).toMatchObject(SECOND);
  });

  it('plans switching it on, stating that each run deletes nothing, then switches it on', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'scheduled_task_set_enabled',
      args: { kind: 'rsync', id, enabled: true },
      planned: async (plan) => {
        expect(plan).toContain(
          `- [${SYSTEM}] Enable ${label}, schedule at 04:30, on ${quiet.name} (id ${id}). Only the enabled flag ` +
            `is sent. It is disabled, so this will enable it. ${DELETES_NOTHING}`,
        );
        expect(plan).not.toContain('Caution:');
        expect(await admin.rsyncTask(description)).toMatchObject({ id, enabled: false });
      },
      through: rsyncTasks('enabled'),
      reads: { id, description, enabled: true },
    });

    expect(value).toMatchObject({ previously_enabled: false, resulting_enabled: true, confirmed: true });
    expect(await admin.rsyncTask(description)).toMatchObject({ id, enabled: true });
  });

  it('plans switching it off, then switches it off', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'scheduled_task_set_enabled',
      args: { kind: 'rsync', id, enabled: false },
      planned: async (plan) => {
        expect(plan).toContain(
          `- [${SYSTEM}] Disable ${label}, schedule at 04:30, on ${quiet.name} (id ${id}). Only the enabled flag ` +
            'is sent. It is enabled, so this will disable it.',
        );
        expect(plan).not.toContain('Caution:');
      },
      through: rsyncTasks('enabled'),
      reads: { id, enabled: false },
    });

    expect(value).toMatchObject({ previously_enabled: true, resulting_enabled: false, confirmed: true });
    expect(await admin.rsyncTask(description)).toMatchObject({ id, enabled: false });
  });
});

needs('pool').describe('automated_task_set_enabled on an init/shutdown script of a real TrueNAS system', () => {
  const journey = useJourney();
  const comment = e2eName('init');
  let id = 0;
  journey.created({
    what: `init/shutdown script ${comment}`,
    remove: (admin) => admin.deleteInitScript(comment),
    exists: async (admin) => (await admin.initScript(comment)) !== null,
  });

  beforeAll(async () => {
    id = await journey.admin().createInitScript(comment);
  }, 60_000);

  it('plans switching it on, naming the script and not its command, then switches it on', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'automated_task_set_enabled',
      args: { id, enabled: true },
      planned: async (plan) => {
        expect(plan).not.toContain(E2E_COMMAND);
        expect(plan).toContain(
          `- [${SYSTEM}] Enable the init/shutdown script with comment "${comment}", when "POSTINIT", type ` +
            `"COMMAND" (id ${id}). It runs at POSTINIT — an init/shutdown script runs at a point in the ` +
            "system's lifecycle rather than at a time of day, has no schedule at all, and " +
            '`automated_tasks_list` is where each lifecycle point is described. Only the enabled flag is ' +
            "sent. It is disabled, so this will enable it. It runs an operator's command;",
        );
        expect(plan).toContain(
          "    Caution: Runs an operator's command or script, which can change or delete data",
        );
        expect(await admin.initScript(comment)).toMatchObject({ id, enabled: false });
      },
      reads: { id, comment, when: 'POSTINIT', type: 'COMMAND', enabled: true },
    });

    expect(value).toMatchObject({ id, previously_enabled: false, resulting_enabled: true, confirmed: true });
    expect(await admin.initScript(comment)).toMatchObject({ id, enabled: true });
  });

  it('plans switching it off, then switches it off', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'automated_task_set_enabled',
      args: { id, enabled: false },
      planned: async (plan) => {
        expect(plan).not.toContain(E2E_COMMAND);
        expect(plan).toContain(`- [${SYSTEM}] Disable the init/shutdown script with comment "${comment}"`);
        expect(plan).toContain('Only the enabled flag is sent. It is enabled, so this will disable it.');
        expect(plan).not.toContain('Caution:');
      },
      reads: { id, enabled: false },
    });

    expect(value).toMatchObject({ id, previously_enabled: true, resulting_enabled: false, confirmed: true });
    expect(await admin.initScript(comment)).toMatchObject({ id, enabled: false });
  });
});
