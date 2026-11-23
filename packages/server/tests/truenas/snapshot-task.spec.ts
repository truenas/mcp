import { beforeAll, expect, it } from 'vitest';
import { e2eName, quietWeekday, useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';

/**
 * Tier 4, update journeys (journey.ts) on a periodic snapshot task with a
 * two-week retention, which the spec makes through the suite's client for a
 * dataset it makes: scheduled_task_set_schedule, scheduled_task_set_enabled
 * off and on, then snapshot_task_run, each planned, confirmed and read back
 * off a real TrueNAS through its paired read tool and the suite's client. The
 * plans that reschedule, enable and run the task must state its retention
 * (truenas-mcp#71). Both schedules are on a quiet weekday, so the task takes no
 * snapshot of its own during the run. Teardown removes the
 * task, then the dataset with the snapshot the run took.
 */

const quiet = quietWeekday();
const FIRST = { minute: '0', hour: '3', dom: '*', month: '*', dow: quiet.dow };
const SECOND = { minute: '30', hour: '4', dom: '*', month: '*', dow: quiet.dow };
const EACH_RUN_DESTROYS =
  'Its retention is 2 WEEK: its snapshots ARE DESTROYED once they are that old. Each run ends in the ' +
  'system-wide retention pass `snapshot_task_run` describes.';
const CAUTION = '    Caution: Destroys its snapshots once they are older than 2 WEEK';

needs('pool').describe('the periodic snapshot task tools on a real TrueNAS system', () => {
  const journey = useJourney();
  const dataset = `${journey.pool}/${e2eName('stk')}`;
  let id = 0;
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
    id = await journey.admin().createSnapshotTask(dataset, { lifetime_value: 2, lifetime_unit: 'WEEK' }, FIRST);
  }, 60_000);

  it('plans a new schedule, stating what each run destroys, then sends it', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'scheduled_task_set_schedule',
      args: { kind: 'periodic_snapshot', id, schedule: SECOND },
      planned: async (plan) => {
        expect(plan).toContain(
          `- [${SYSTEM}] Change when the periodic snapshot task with dataset "${dataset}" (id ${id}) runs, ` +
            `to at 04:30, on ${quiet.name}. Only the schedule is sent. Its schedule now is at 03:00, on ` +
            `${quiet.name}. No daily window is sent, and its current window is the whole day;`,
        );
        expect(plan).toContain(EACH_RUN_DESTROYS);
        expect(plan).toContain(CAUTION);
        expect((await admin.snapshotTasks(dataset))[0]?.schedule).toMatchObject(FIRST);
      },
      reads: { id, dataset, schedule: expect.objectContaining(SECOND) },
    });

    expect(value).toMatchObject({ kind: 'periodic_snapshot', id, lookup: 'FOUND', changed: true, confirmed: true });
    expect((await admin.snapshotTasks(dataset))[0]?.schedule).toMatchObject(SECOND);
  });

  it('plans switching it off, then switches it off', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'scheduled_task_set_enabled',
      args: { kind: 'periodic_snapshot', id, enabled: false },
      planned: async (plan) => {
        expect(plan).toContain(
          `- [${SYSTEM}] Disable the periodic snapshot task with dataset "${dataset}", schedule at 04:30, ` +
            `on ${quiet.name} (id ${id}). Only the enabled flag is sent. It is enabled, so this will disable it.`,
        );
        expect(plan).not.toContain('Caution:');
        expect(await admin.snapshotTasks(dataset)).toEqual([expect.objectContaining({ id, enabled: true })]);
      },
      reads: { id, enabled: false },
    });

    expect(value).toMatchObject({ previously_enabled: true, resulting_enabled: false, changed: true, confirmed: true });
    expect(await admin.snapshotTasks(dataset)).toEqual([expect.objectContaining({ id, enabled: false })]);
  });

  it('plans switching it on, stating what each run destroys, then switches it on', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'scheduled_task_set_enabled',
      args: { kind: 'periodic_snapshot', id, enabled: true },
      planned: async (plan) => {
        expect(plan).toContain(
          `- [${SYSTEM}] Enable the periodic snapshot task with dataset "${dataset}", schedule at 04:30, ` +
            `on ${quiet.name} (id ${id}). Only the enabled flag is sent. It is disabled, so this will enable it. ` +
            EACH_RUN_DESTROYS,
        );
        expect(plan).toContain(CAUTION);
        expect(await admin.snapshotTasks(dataset)).toEqual([expect.objectContaining({ id, enabled: false })]);
      },
      reads: { id, enabled: true },
    });

    expect(value).toMatchObject({ previously_enabled: false, resulting_enabled: true, changed: true, confirmed: true });
    expect(await admin.snapshotTasks(dataset)).toEqual([expect.objectContaining({ id, enabled: true })]);
  });

  it('plans a run, stating its retention and the system-wide pass, then takes a snapshot', async () => {
    const admin = journey.admin();
    expect(await admin.snapshotsOf(dataset)).toEqual([]);
    const { value } = await journey.actThenRead({
      tool: 'snapshot_task_run',
      args: { id },
      planned: async (plan) => {
        expect(plan).toContain(
          `- [${SYSTEM}] Run the periodic snapshot task with dataset "${dataset}", schedule at 04:30, ` +
            `on ${quiet.name} (id ${id}) now. It snapshots that dataset only, not its children. Its own retention ` +
            'is 2 WEEK, as `snapshot_tasks_list` reports it, so the snapshot this run takes is destroyed ' +
            'that long after it is taken. The task was enabled when this plan was made. RUNNING THIS DOES ' +
            'NOT ONLY TAKE A SNAPSHOT.',
        );
        expect(await admin.snapshotsOf(dataset)).toEqual([]);
      },
      readArgs: (confirmed) => ({ job_id: (confirmed as { job_id: number }).job_id }),
      reads: (confirmed) => ({
        id: (confirmed as { job_id: number }).job_id,
        method: 'pool.snapshottask.run',
        state: 'SUCCESS',
      }),
    });

    expect(value).toMatchObject({ task_id: id, job_id: expect.any(Number), ended: true, succeeded: true });
    const taken = await admin.snapshotsOf(dataset);
    expect(taken).toHaveLength(1);
    const listed = (await journey.read('snapshots_list', { dataset })) as { snapshots: { name: string }[] };
    expect(listed.snapshots.map((snapshot) => snapshot.name)).toEqual(taken);
  });
});
