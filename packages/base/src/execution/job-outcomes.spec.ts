import { describe, expect, it } from 'vitest';
import { TrueNasApiClient } from '@truenas/api-client';
import { lastValueFrom, NEVER, of, startWith, switchMap, take } from 'rxjs';
import { SystemHandle } from '@/catalog/tool';
import { observeJobs } from '@/execution/job-outcomes';

function handleWith(client: object): SystemHandle {
  return { name: 'nas', client: client as unknown as TrueNasApiClient };
}

/** A client that starts job 42 and tracks any id to the given final record. */
function jobClient(final: object) {
  return {
    api: {
      callAndGetJobId: () => of(42),
      trackJob: (id: number) => of({ id, state: 'RUNNING' }, { id, ...final }),
      call: () => of('answer'),
    },
  };
}

async function startAndTrack(system: SystemHandle): Promise<unknown> {
  const { api } = system.client;
  return lastValueFrom(api.callAndGetJobId('pool.scrub.scrub', ['tank']).pipe(switchMap((id) => api.trackJob(id))));
}

describe('observeJobs', () => {
  it('names a job this call started that ended FAILED, with its error', async () => {
    const observed = observeJobs(handleWith(jobClient({ state: 'FAILED', error: 'disk sdb is busy' })));
    await startAndTrack(observed.system);
    expect(observed.failures()).toEqual(['Job 42 ended FAILED: disk sdb is busy']);
  });

  it('names an ABORTED job, and leaves out an error the record does not carry', async () => {
    const observed = observeJobs(handleWith(jobClient({ state: 'ABORTED', error: null })));
    await startAndTrack(observed.system);
    expect(observed.failures()).toEqual(['Job 42 ended ABORTED']);
  });

  it('names nothing for a job that ended SUCCESS', async () => {
    const observed = observeJobs(handleWith(jobClient({ state: 'SUCCESS' })));
    await startAndTrack(observed.system);
    expect(observed.failures()).toEqual([]);
  });

  it('names nothing for a job that ended FINISHED, which the tools read as success', async () => {
    const observed = observeJobs(handleWith(jobClient({ state: 'FINISHED' })));
    await startAndTrack(observed.system);
    expect(observed.failures()).toEqual([]);
  });

  it('names nothing for a job it only followed, as job_abort follows one', async () => {
    const observed = observeJobs(handleWith(jobClient({ state: 'FAILED', error: 'aborted by user' })));
    await lastValueFrom(observed.system.client.api.trackJob(7));
    expect(observed.failures()).toEqual([]);
  });

  it('names nothing for a job whose tracking did not complete', async () => {
    const client = {
      api: {
        callAndGetJobId: () => of(42),
        trackJob: () => NEVER.pipe(startWith({ id: 42, state: 'FAILED' })),
      },
    };
    const observed = observeJobs(handleWith(client));
    const { api } = observed.system.client;
    await lastValueFrom(api.callAndGetJobId('pool.scrub.scrub', ['tank']).pipe(switchMap((id) => api.trackJob(id).pipe(take(1)))));
    expect(observed.failures()).toEqual([]);
  });

  it('names nothing where the final state could not be read', async () => {
    const observed = observeJobs(handleWith(jobClient({ state: 7 })));
    await startAndTrack(observed.system);
    expect(observed.failures()).toEqual([]);
  });

  it('counts a job api.job or a client.ops operation started', async () => {
    const failed = of({ state: 'RUNNING' }, { id: 9, state: 'FAILED', error: 'image not found' });
    const observed = observeJobs(
      handleWith({ api: { job: () => failed }, ops: { containerStart: () => failed, containerQuery: () => failed } }),
    );
    const { api, ops } = observed.system.client;
    await lastValueFrom(api.job('pool.scrub.scrub', ['tank']));
    await lastValueFrom(ops.containerStart('9'));
    await lastValueFrom(ops.containerQuery());
    expect(observed.failures()).toEqual(['Job 9 ended FAILED: image not found', 'Job 9 ended FAILED: image not found']);
  });

  it('names a failed operation whose record carries no id', async () => {
    const observed = observeJobs(handleWith({ ops: { containerStop: () => of({ state: 'FAILED' }) } }));
    await lastValueFrom(observed.system.client.ops.containerStop('9', { force: false }));
    expect(observed.failures()).toEqual(['A job ended FAILED']);
  });

  it('passes every other request through unchanged', async () => {
    const observed = observeJobs(handleWith(jobClient({ state: 'SUCCESS' })));
    await expect(lastValueFrom(observed.system.client.api.call('system.info'))).resolves.toBe('answer');
    expect(observed.failures()).toEqual([]);
  });

  it('passes a client faked without api or ops through', () => {
    const observed = observeJobs(handleWith({}));
    expect(observed.system.client.api).toBeUndefined();
    expect(observed.failures()).toEqual([]);
  });
});
