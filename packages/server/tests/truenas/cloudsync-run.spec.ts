import { beforeAll, expect, it } from 'vitest';
import { e2eName, quietWeekday, useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';

/**
 * Tier 4, journeys (journey.ts) for cloudsync_run, then for
 * scheduled_task_set_schedule and scheduled_task_set_enabled off and on, on
 * the same task: each planned, confirmed and read back off a real TrueNAS
 * through cloudsync_tasks_list, by the task's id, and the suite's client.
 * The new schedule is on a quiet weekday, so the task does not run again.
 *
 * The spec makes a cloud sync task that pulls, in COPY mode, from an HTTP
 * credential for a port on the system itself into a dataset in the test
 * pool. Its pre-script writes one file into a second dataset and serves that
 * dataset there with Python's http.server, so the target is one the system
 * can always reach and the file is what the run copies. Once the run's job
 * has ended in SUCCESS, cloudsync_tasks_list reads the task SUCCESS with no
 * error, and the suite's client lists the file in the destination. Teardown
 * removes the task, its credential and both datasets; the server exits on
 * its own after SERVE_SECONDS.
 */

/** Long enough to outlast the copy, which starts after the pre-script returns. */
const SERVE_SECONDS = 120;
const PORT = 47122;
const FILE = 'truenas-mcp-e2e.txt';

const quiet = quietWeekday();
const QUIET = { minute: '30', hour: '4', dom: '*', month: '*', dow: quiet.dow };
const COPIES =
  'Transfer mode COPY: new and changed files are copied to the destination, and nothing is deleted at either end.';

function syncTasks(field: string): { read: string; field: string; key: string } {
  return { read: 'cloudsync_tasks_list', field: `[].${field}`, key: 'id' };
}

/**
 * Writes the file, stops a server an earlier run left on the port, starts one
 * detached from the script's output, then returns once it serves the file.
 */
function preScript(served: string): string {
  const server = `http.server ${PORT} --bind 127.0.0.1`;
  return [
    '#!/bin/sh',
    `printf 'copied by cloudsync_run\\n' > ${served}/${FILE} || exit 1`,
    `pkill -f '${server}' && sleep 1`,
    `setsid timeout ${SERVE_SECONDS} python3 -m ${server} --directory ${served} </dev/null >/dev/null 2>&1 &`,
    'for attempt in 1 2 3 4 5 6 7 8 9 10; do',
    `  python3 -c 'import urllib.request; urllib.request.urlopen("http://127.0.0.1:${PORT}/${FILE}", timeout=1)' ` +
      '2>/dev/null && exit 0',
    '  sleep 0.5',
    'done',
    'exit 1',
    '',
  ].join('\n');
}

needs('pool', 'egress').describe('cloudsync_run on a real TrueNAS system', () => {
  const journey = useJourney();
  const source = `${journey.pool}/${e2eName('csrc')}`;
  const target = `${journey.pool}/${e2eName('cdst')}`;
  const credential = e2eName('http');
  const task = e2eName('sync');
  const label = `the cloud sync task with description "${task}", path "/mnt/${target}", direction "PULL"`;
  let id = 0;
  for (const dataset of [source, target]) {
    journey.created({
      what: `dataset ${dataset}`,
      remove: (admin) => admin.destroyDataset(dataset),
      exists: (admin) => admin.datasetExists(dataset),
    });
  }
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

  beforeAll(async () => {
    const admin = journey.admin();
    await admin.createDataset(source);
    await admin.createDataset(target);
    const credentials = await admin.createHttpCredential(credential, `http://127.0.0.1:${PORT}/`);
    id = await admin.createCloudSync(task, credentials, `/mnt/${target}`, preScript(`/mnt/${source}`));
  }, 60_000);

  it('plans without running, then runs the task, which copies the served file into the dataset', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'cloudsync_run',
      args: { id },
      planned: async (plan) => {
        expect(plan).toContain(
          `Run the cloud sync task with description "${task}", path "/mnt/${target}", direction "PULL", ` +
            'transfer mode "COPY"',
        );
        expect(plan).toContain(`credential name "${credential}"`);
        expect(plan).toContain('This run does all of that for real.');
        expect(await admin.fileNames(`/mnt/${target}`)).not.toContain(FILE);
      },
      reads: { id, state: 'SUCCESS', error: null },
    });

    expect(value).toMatchObject({
      task_id: id,
      dry_run: false,
      job_id: expect.any(Number),
      ended: true,
      succeeded: true,
      state: 'SUCCESS',
      error: null,
    });
    const job = (value as { job_id: number }).job_id;
    expect(await admin.job(job)).toMatchObject({ method: 'cloudsync.sync', state: 'SUCCESS' });
    expect(await admin.fileNames(`/mnt/${target}`)).toContain(FILE);
  });

  it('plans a new schedule for the task, stating its transfer mode, then sends it', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'scheduled_task_set_schedule',
      args: { kind: 'cloud_sync', id, schedule: QUIET },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Change when ${label}`);
        expect(plan).toContain(`(id ${id}) runs, to at 04:30, on ${quiet.name}. Only the schedule is sent.`);
        expect(plan).toContain(COPIES);
        expect(plan).not.toContain('Caution:');
        expect((await admin.cloudSyncTask(task))?.schedule).not.toMatchObject(QUIET);
      },
      through: syncTasks('schedule'),
      reads: { id, description: task, schedule: expect.objectContaining(QUIET) },
    });

    expect(value).toMatchObject({ kind: 'cloud_sync', id, lookup: 'FOUND', changed: true, confirmed: true });
    expect((await admin.cloudSyncTask(task))?.schedule).toMatchObject(QUIET);
  });

  it('plans switching the task off, then switches it off', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'scheduled_task_set_enabled',
      args: { kind: 'cloud_sync', id, enabled: false },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Disable ${label}`);
        expect(plan).toContain(
          `schedule at 04:30, on ${quiet.name} (id ${id}). Only the enabled flag is sent. It is enabled, so this ` +
            'will disable it.',
        );
        expect(await admin.cloudSyncTask(task)).toMatchObject({ id, enabled: true });
      },
      through: syncTasks('enabled'),
      reads: { id, enabled: false },
    });

    expect(value).toMatchObject({ previously_enabled: true, resulting_enabled: false, changed: true, confirmed: true });
    expect(await admin.cloudSyncTask(task)).toMatchObject({ id, enabled: false });
  });

  it('plans switching the task on, stating its transfer mode, then switches it on', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'scheduled_task_set_enabled',
      args: { kind: 'cloud_sync', id, enabled: true },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Enable ${label}`);
        expect(plan).toContain(`It is disabled, so this will enable it. ${COPIES}`);
        expect(plan).not.toContain('Caution:');
        expect(await admin.cloudSyncTask(task)).toMatchObject({ id, enabled: false });
      },
      through: syncTasks('enabled'),
      reads: { id, enabled: true },
    });

    expect(value).toMatchObject({ previously_enabled: false, resulting_enabled: true, changed: true, confirmed: true });
    expect(await admin.cloudSyncTask(task)).toMatchObject({ id, enabled: true });
  });
});
