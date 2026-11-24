import { beforeAll, expect, it } from 'vitest';
import { jobEnded } from './admin-system';
import { e2eName, useJourney } from './journey';
import { needs } from './needs';

/**
 * Tier 4, a journey (journey.ts) for job_abort: planned, confirmed and read
 * back off a real TrueNAS through tasks_recent_runs, by the job's id, and the
 * suite's client.
 *
 * job_abort stops only data-movement jobs that report themselves abortable,
 * which neither a scrub nor a `replication.run` does. The spec makes a cloud
 * sync task that pulls into a dataset over HTTP from a port on the system
 * itself, starts it through the suite's client, and aborts it. A cloud sync
 * sees an abort only while rclone runs, not during its pre-script, so the
 * pre-script starts a listener there that accepts and never answers: rclone
 * waits on it, gets no listing and copies nothing. A job no task schedule
 * started is what tasks_recent_runs then reports. Where the run ends first,
 * the test says so and skips. Teardown aborts a run still going, then
 * removes the task, its credential and the dataset; the listener exits on
 * its own after HOLD_SECONDS.
 */

/** Long enough to outlast the plan, the confirmation and the abort. */
const HOLD_SECONDS = 300;
const SILENT_PORT = 47121;
const SILENT = `http://127.0.0.1:${SILENT_PORT}/`;
/** Starts the listener detached from the script's output, then returns once it accepts. */
const PRE_SCRIPT = [
  '#!/bin/sh',
  `setsid timeout ${HOLD_SECONDS} python3 -c '`,
  'import socket',
  'server = socket.socket()',
  'server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)',
  `server.bind(("127.0.0.1", ${SILENT_PORT}))`,
  'server.listen()',
  'held = []',
  'while True:',
  '    held.append(server.accept())',
  "' </dev/null >/dev/null 2>&1 &",
  'for attempt in 1 2 3 4 5 6 7 8 9 10; do',
  `  python3 -c 'import socket; socket.create_connection(("127.0.0.1", ${SILENT_PORT}), 1).close()' 2>/dev/null && exit 0`,
  '  sleep 0.5',
  'done',
  'exit 1',
  '',
].join('\n');

needs('pool').describe('job_abort on a real TrueNAS system', () => {
  const journey = useJourney();
  const dataset = `${journey.pool}/${e2eName('jdst')}`;
  const credential = e2eName('http');
  const task = e2eName('sync');
  let job: number | undefined;
  journey.created({
    what: `dataset ${dataset}`,
    remove: (admin) => admin.destroyDataset(dataset),
    exists: (admin) => admin.datasetExists(dataset),
  });
  journey.created({
    what: `cloud credential ${credential}`,
    remove: (admin) => admin.deleteCloudCredential(credential),
    exists: async (admin) => (await admin.cloudCredentialId(credential)) !== null,
  });
  journey.created({
    what: `cloud sync task ${task}`,
    remove: (admin) => admin.deleteCloudSync(task),
    exists: async (admin) => (await admin.cloudSyncId(task)) !== null,
  });
  journey.created({
    what: 'the cloud sync run still going',
    remove: async (admin) => (job === undefined ? undefined : admin.abortJob(job)),
    exists: async (admin) => job !== undefined && !jobEnded(await admin.job(job)),
  });

  beforeAll(async () => {
    const admin = journey.admin();
    await admin.createDataset(dataset);
    const credentials = await admin.createHttpCredential(credential, SILENT);
    const id = await admin.createCloudSync(task, credentials, `/mnt/${dataset}`, PRE_SCRIPT);
    job = await admin.runCloudSync(id);
  }, 120_000);

  it('plans the abort without aborting, then aborts the running cloud sync', async (context) => {
    const admin = journey.admin();
    const id = job ?? 0;
    for (let waited = 0; waited < 30_000 && (await admin.job(id))?.state !== 'RUNNING'; waited += 500) {
      if (jobEnded(await admin.job(id))) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    const before = await admin.job(id);
    if (before?.state !== 'RUNNING') {
      context.skip(`the cloud sync was ${before?.state ?? 'not listed'} before it could be aborted, so there was no run to abort`);
    }

    const { value } = await journey.actThenRead({
      tool: 'job_abort',
      args: { id },
      planned: async (plan) => {
        expect(plan).toContain(`Abort job ${id}, a \`cloudsync.sync\` run`);
        expect(plan).toContain('WHAT AN ABORTED `cloudsync.sync` RUN LEAVES BEHIND');
        expect(plan).toContain('It was RUNNING when this plan was made.');
        // It may have finished by now, but nothing has aborted it.
        expect((await admin.job(id))?.state).not.toBe('ABORTED');
      },
      readArgs: { job_id: id },
      // As the abort found it: the run can still finish before the abort lands.
      reads: (confirmed) => ({ id, method: 'cloudsync.sync', state: (confirmed as { state: unknown }).state }),
    });

    const aborted = value as { aborted: boolean | null; state: string | null };
    if (aborted.aborted === false) {
      context.skip(`the cloud sync ended in ${String(aborted.state)} before the abort reached it`);
    }
    expect(value).toMatchObject({ job_id: id, ended: true, aborted: true, confirmed: true, state: 'ABORTED' });
    expect(await admin.job(id)).toMatchObject({ method: 'cloudsync.sync', state: 'ABORTED' });
  });
});
