import { beforeAll, expect, it } from 'vitest';
import { e2eName, useJourney } from './journey';
import { needs } from './needs';

/**
 * Tier 4, a journey (journey.ts) for replication_run, on an appliance only: a
 * local replication task the suite's client makes, from a dataset in the test
 * pool to a new one beside it, unscheduled and keeping every snapshot at the
 * target. Once the run's job has ended in SUCCESS, replication_status reads
 * the task FINISHED, and snapshots_list on the target and the suite's client
 * each show the snapshot it sent. Teardown removes the task and both datasets.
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
});
