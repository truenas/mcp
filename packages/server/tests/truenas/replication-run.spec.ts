import { beforeAll, expect, it } from 'vitest';
import { e2eName, quietWeekday, useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';

/**
 * Tier 4, journeys (journey.ts) for replication_run, on an appliance only: a
 * local replication task the suite's client makes, from a dataset in the test
 * pool to a new one beside it, unscheduled and keeping every snapshot at the
 * target. Once the run's job has ended in SUCCESS, replication_status reads
 * the task FINISHED, and snapshots_list on the target and the suite's client
 * each show the snapshot it sent. Then, on the same task,
 * scheduled_task_set_schedule moves it to another time on a quiet weekday,
 * and scheduled_task_set_enabled switches it off and on. TrueNAS refuses a
 * schedule on a task that is not `auto`, so the suite's client first makes it
 * `auto` with a schedule of its own; neither time comes round during the run.
 * Teardown removes the task and both datasets.
 */

/** The snapshots the task sends: the one the spec takes is named after it. */
const SCHEMA = 'e2e-%Y-%m-%d_%H-%M';

/** `SCHEMA` filled in with the time now, in UTC. */
function schemaName(): string {
  const now = new Date();
  const two = (n: number) => String(n).padStart(2, '0');
  return (
    `e2e-${now.getUTCFullYear()}-${two(now.getUTCMonth() + 1)}-${two(now.getUTCDate())}_` +
    `${two(now.getUTCHours())}-${two(now.getUTCMinutes())}`
  );
}

const JOB_WITHIN_MS = 60_000;

const quiet = quietWeekday();
const EARLIER = { minute: '15', hour: '3', dom: '*', month: '*', dow: quiet.dow };
const QUIET = { minute: '30', hour: '4', dom: '*', month: '*', dow: quiet.dow };
const KEEPS_EVERYTHING =
  'Its retention policy is `NONE`, so each run applies no retention at the destination. It does not allow ' +
  "replication from scratch, so it does not destroy the destination's snapshots to start over.";
const STATUS_ENABLED = { read: 'replication_status', field: '[].enabled', key: 'id' };

needs('appliance', 'pool').describe('replication_run on a real TrueNAS system', () => {
  const journey = useJourney();
  const source = `${journey.pool}/${e2eName('rsrc')}`;
  const target = `${journey.pool}/${e2eName('rdst')}`;
  const name = e2eName('repl');
  const snapshot = schemaName();
  let id = 0;
  for (const dataset of [source, target]) {
    journey.created({
      what: `dataset ${dataset}`,
      remove: (admin) => admin.destroyDataset(dataset),
      exists: (admin) => admin.datasetExists(dataset),
    });
  }
  journey.created({
    what: `replication task ${name}`,
    remove: (admin) => admin.deleteReplication(name),
    exists: async (admin) => (await admin.replicationId(name)) !== null,
  });

  beforeAll(async () => {
    const admin = journey.admin();
    await admin.createDataset(source);
    await admin.createSnapshot(source, snapshot);
    id = await admin.createLocalReplication(name, source, target, SCHEMA);
  }, 60_000);

  it('plans without running, then runs the task, which sends the snapshot to the target', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'replication_run',
      args: { id },
      planned: async (plan) => {
        expect(plan).toContain(
          `Run the replication task "${name}" (id ${id}) now. It replicates "${source}" to "${target}", both on ` +
            'this system (transport `LOCAL`). It replicates those datasets only, not their children.',
        );
        expect(plan).toContain('The task was enabled when this plan was made.');
        expect(await admin.datasetExists(target)).toBe(false);
      },
      // The task can read PENDING until the run gets going, so the read waits for its job to end.
      settle: async (confirmed) => {
        expect(confirmed).toMatchObject({ task_id: id, job_id: expect.any(Number) });
        const job = (confirmed as { job_id: number }).job_id;
        let state: string | null = null;
        for (const deadline = Date.now() + JOB_WITHIN_MS; Date.now() < deadline; ) {
          state = (await admin.job(job))?.state ?? null;
          if (state !== null && state !== 'RUNNING' && state !== 'WAITING') {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 1_000));
        }
        expect(state, `replication job ${job}`).toBe('SUCCESS');
      },
      reads: { id, state: 'FINISHED', error: null },
    });

    expect(value).toMatchObject({ task_id: id, job_id: expect.any(Number) });
    const listed = (await journey.read('snapshots_list', { dataset: target })) as { snapshots: { name: string }[] };
    expect(listed.snapshots.map((row) => row.name)).toContain(`${target}@${snapshot}`);
    expect(await admin.snapshotsOf(target)).toContain(`${target}@${snapshot}`);
  });

  // replication_status carries no schedule, so the row only shows the task is
  // still there; the schedule is read off the tool's answer and the suite's client.
  it('plans moving the scheduled task to another time, then sends the new schedule', async () => {
    const admin = journey.admin();
    await admin.scheduleReplication(id, EARLIER);
    const { value } = await journey.actThenRead({
      tool: 'scheduled_task_set_schedule',
      args: { kind: 'replication', id, schedule: QUIET },
      planned: async (plan) => {
        expect(plan).toContain(
          `- [${SYSTEM}] Change when the replication task with name "${name}", target dataset "${target}" ` +
            `(id ${id}) runs, to at 04:30, on ${quiet.name}. Only the schedule is sent. Its schedule now is ` +
            `at 03:15, on ${quiet.name}.`,
        );
        expect(plan).toContain(KEEPS_EVERYTHING);
        expect(plan).not.toContain('Caution:');
        expect((await admin.replicationTask(name))?.schedule).toMatchObject(EARLIER);
      },
      through: { read: 'replication_status', field: '[].id' },
      reads: { id, name },
    });

    expect(value).toMatchObject({
      kind: 'replication',
      id,
      lookup: 'FOUND',
      previously_unscheduled: false,
      previous_schedule: expect.objectContaining(EARLIER),
      resulting_schedule: expect.objectContaining(QUIET),
      confirmed: true,
    });
    expect((await admin.replicationTask(name))?.schedule).toMatchObject(QUIET);
  });

  it('plans switching the task off, then switches it off', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'scheduled_task_set_enabled',
      args: { kind: 'replication', id, enabled: false },
      planned: async (plan) => {
        expect(plan).toContain(
          `- [${SYSTEM}] Disable the replication task with name "${name}", target dataset "${target}", schedule ` +
            `at 04:30, on ${quiet.name} (id ${id}). Only the enabled flag is sent. It is enabled, so this will disable it.`,
        );
        expect(await admin.replicationTask(name)).toMatchObject({ id, enabled: true });
      },
      through: STATUS_ENABLED,
      reads: { id, enabled: false },
    });

    expect(value).toMatchObject({ previously_enabled: true, resulting_enabled: false, changed: true, confirmed: true });
    expect(await admin.replicationTask(name)).toMatchObject({ id, enabled: false });
  });

  it('plans switching the task on, stating that each run destroys nothing, then switches it on', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'scheduled_task_set_enabled',
      args: { kind: 'replication', id, enabled: true },
      planned: async (plan) => {
        expect(plan).toContain(
          `- [${SYSTEM}] Enable the replication task with name "${name}", target dataset "${target}", schedule ` +
            `at 04:30, on ${quiet.name} (id ${id}). Only the enabled flag is sent. It is disabled, so this will ` +
            `enable it. ${KEEPS_EVERYTHING}`,
        );
        expect(plan).not.toContain('Caution:');
        expect(await admin.replicationTask(name)).toMatchObject({ id, enabled: false });
      },
      through: STATUS_ENABLED,
      reads: { id, enabled: true },
    });

    expect(value).toMatchObject({ previously_enabled: false, resulting_enabled: true, changed: true, confirmed: true });
    expect(await admin.replicationTask(name)).toMatchObject({ id, enabled: true });
  });
});
