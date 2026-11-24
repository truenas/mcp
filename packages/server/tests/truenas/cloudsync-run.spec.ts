import { beforeAll, expect, it } from 'vitest';
import { e2eName, useJourney } from './journey';
import { needs } from './needs';

/**
 * Tier 4, a journey (journey.ts) for cloudsync_run: planned, confirmed and
 * read back off a real TrueNAS through cloudsync_tasks_list, by the task's
 * id, and the suite's client.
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
});
