import { beforeAll, expect, it } from 'vitest';
import { e2eName, quietWeekday, useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';

/**
 * Tier 4, a create journey (journey.ts): snapshot_task_create making a
 * periodic snapshot task with a two-week retention for a dataset the spec
 * makes, planned, confirmed and read back off a real TrueNAS through
 * snapshot_tasks_list and the suite's client. It runs on a quiet weekday, so
 * it does not fire during the run. Teardown removes the task, then the
 * dataset.
 */

const quiet = quietWeekday();
const SCHEDULE = { minute: '0', hour: '3', dom: '*', month: '*', dow: quiet.dow };

needs('pool').describe('snapshot_task_create on a real TrueNAS system', () => {
  const journey = useJourney();
  const dataset = `${journey.pool}/${e2eName('stc')}`;
  journey.created({
    what: `dataset ${dataset}`,
    remove: (admin) => admin.destroyDataset(dataset),
    exists: (admin) => admin.datasetExists(dataset),
  });
  journey.created({
    what: `periodic snapshot tasks of ${dataset}`,
    remove: (admin) => admin.deleteSnapshotTasks(dataset),
    exists: async (admin) => (await admin.snapshotTasks(dataset)).length > 0,
  });

  beforeAll(async () => {
    await journey.admin().createDataset(dataset);
  }, 60_000);

  it('plans without creating, then creates the task the plan named, retention first', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'snapshot_task_create',
      args: { dataset, schedule: SCHEDULE, lifetime_value: 2, lifetime_unit: 'WEEK' },
      planned: async (plan) => {
        expect(plan).toContain(
          `- [${SYSTEM}] Create a periodic snapshot task for dataset "${dataset}" ` +
            `(that dataset only, not its children), at 03:00, on ${quiet.name}, keeping each ` +
            'snapshot for 2 WEEK. It is created enabled. SNAPSHOTS OLDER THAN THE RETENTION PERIOD ARE ' +
            'REMOVED AUTOMATICALLY: each snapshot this task takes is destroyed once it is older than 2 WEEK',
        );
        expect(await admin.snapshotTasks(dataset)).toEqual([]);
      },
      reads: (confirmed) => ({
        id: (confirmed as { task: { id: number } }).task.id,
        dataset,
        enabled: true,
        recursive: false,
        lifetime_value: 2,
        lifetime_unit: 'WEEK',
        schedule: { ...SCHEDULE, begin: '00:00', end: '23:59' },
        schedule_description: `at 03:00, on ${quiet.name}`,
      }),
    });

    expect(value).toMatchObject({ task: { dataset, enabled: true }, confirmed: true });
    const id = (value as { task: { id: number } }).task.id;
    expect(await admin.snapshotTasks(dataset)).toEqual([
      expect.objectContaining({
        id,
        enabled: true,
        lifetime_value: 2,
        lifetime_unit: 'WEEK',
        schedule: expect.objectContaining(SCHEDULE),
      }),
    ]);
  });
});
