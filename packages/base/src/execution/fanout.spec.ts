import { describe, expect, it, vi } from 'vitest';
import { ConnectionLostError, TrueNasApiClient } from '@truenas/api-client';
import { concat, defer, firstValueFrom, lastValueFrom, NEVER, Observable, of, switchMap, throwError } from 'rxjs';
import { fanOut, succeeded } from '@/execution/fanout';

const RESPONSE_DEADLINE_MS = 30_000;
import { SystemHandle } from '@/catalog/tool';
import { vmCreate } from '@/tools/vms';

const system = (name: string): SystemHandle => ({
  name,
  client: {} as TrueNasApiClient,
});

describe('fanOut', () => {
  it('returns structured per-system results on partial failure', async () => {
    const results = await fanOut([system('a'), system('b')], async ({ name }) => {
      if (name === 'b') {
        throw new Error('parent dataset missing');
      }
      return 'created';
    });

    expect(results).toEqual([
      { system: 'a', status: 'SUCCESS', value: 'created' },
      {
        system: 'b',
        status: 'ERROR',
        error: { message: 'parent dataset missing', errname: null, errno: null },
      },
    ]);
  });

  it('stringifies non-Error throws', async () => {
    const results = await fanOut([system('a')], async () => {
      throw 'boom';
    });
    expect(results).toEqual([
      { system: 'a', status: 'ERROR', error: { message: 'boom', errname: null, errno: null } },
    ]);
  });

  it('ends the call for a system that never answers and keeps the others', async () => {
    vi.useFakeTimers();
    try {
      const silent = { name: 'b', client: { api: { call: () => NEVER } } as unknown as TrueNasApiClient };
      const pending = fanOut([system('a'), silent], async ({ name, client }) =>
        name === 'a' ? 'healthy' : firstValueFrom(client.api.call('system.info')),
      );
      await vi.advanceTimersByTimeAsync(RESPONSE_DEADLINE_MS);
      const results = await pending;
      expect(results).toEqual([
        { system: 'a', status: 'SUCCESS', value: 'healthy' },
        {
          system: 'b',
          status: 'ERROR',
          error: {
            message:
              'System "b" did not respond: a request went unanswered for 30 seconds. ' +
              'No new request is made to it for this call.',
            errname: null,
            errno: null,
          },
        },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a mutation given up on as an unknown outcome, not a failure', async () => {
    vi.useFakeTimers();
    try {
      const silent = { name: 'b', client: { api: { call: () => NEVER } } as unknown as TrueNasApiClient };
      const pending = fanOut([silent], async ({ client }) => firstValueFrom(client.api.call('system.info')), {
        mutation: true,
      });
      await vi.advanceTimersByTimeAsync(RESPONSE_DEADLINE_MS);
      const [result] = await pending;
      expect(result.status === 'ERROR' && result.error.message).toBe(
        'System "b" did not respond: a request went unanswered for 30 seconds. ' +
          'No new request is made to it for this call. The outcome there is UNKNOWN: ' +
          'the change may or may not have been applied, and an operation already under way is left to finish. ' +
          'Read its current state before retrying.',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  describe('when the connection is lost before an answer', () => {
    const losing = (verb: string, method: string, group = 'api') => {
      const sent = vi.fn(() => throwError(() => new ConnectionLostError(method)));
      // Deferred, as the client's is: a request is sent only once subscribed.
      const request = () => defer(sent);
      return { sent, handle: { name: 'b', client: { [group]: { [verb]: request } } as unknown as TrueNasApiClient } };
    };
    const unknown = (method: string) =>
      `System "b" did not respond: the connection was lost before '${method}' was answered. ` +
      'No new request is made to it for this call. The outcome there is UNKNOWN: ' +
      'the change may or may not have been applied, and an operation already under way is left to finish. ' +
      'Read its current state before retrying.';
    const swallowed = async (source: Observable<unknown>) => {
      try {
        await firstValueFrom(source);
      } catch {
        // A tool that reports a failed request as data, and carries on.
      }
      return 'not made';
    };

    it('reports a change as an unknown outcome even where the tool swallowed the failure, and sends no more', async () => {
      const { sent, handle } = losing('call', 'vm.device.create');
      const [result] = await fanOut(
        [handle],
        async ({ client }) => {
          await swallowed(client.api.call('vm.device.create', [{}] as never));
          return swallowed(client.api.call('vm.device.create', [{}] as never));
        },
        { mutation: true },
      );
      expect(result.status === 'ERROR' && result.error.message).toBe(unknown('vm.device.create'));
      expect(sent).toHaveBeenCalledTimes(1);
    });

    it('reports a job start and an operation the same way', async () => {
      const job = losing('callAndGetJobId', 'filesystem.setperm');
      const operation = losing('containerStart', 'container.start', 'ops');
      const [started] = await fanOut(
        [job.handle],
        ({ client }) => swallowed(client.api.callAndGetJobId('filesystem.setperm', [{}] as never)),
        { mutation: true },
      );
      const [operated] = await fanOut(
        [operation.handle],
        ({ client }) => swallowed(client.ops.containerStart('c1' as never)),
        { mutation: true },
      );
      expect(started.status === 'ERROR' && started.error.message).toBe(unknown('filesystem.setperm'));
      expect(operated.status === 'ERROR' && operated.error.message).toBe(unknown('container.start'));
    });

    it('leaves an operation that had answered to the tool', async () => {
      const containerStart = () =>
        concat(of({ id: 7, state: 'RUNNING' }), throwError(() => new ConnectionLostError('core.get_jobs')));
      const handle = { name: 'b', client: { ops: { containerStart } } as unknown as TrueNasApiClient };
      const [result] = await fanOut(
        [handle],
        async ({ client }) => lastValueFrom(client.ops.containerStart('c1' as never)).catch(() => 'under way'),
        { mutation: true },
      );
      expect(result).toEqual({ system: 'b', status: 'SUCCESS', value: 'under way' });
    });

    it('leaves a lost read to the tool, on a mutation or not', async () => {
      const query = losing('query', 'vm.device.query');
      const call = losing('call', 'smb.config');
      const readOnly = losing('call', 'vm.device.create');
      const results = [
        await fanOut([query.handle], ({ client }) => swallowed(client.api.query('vm.device.query')), { mutation: true }),
        await fanOut([call.handle], ({ client }) => swallowed(client.api.call('smb.config')), { mutation: true }),
        await fanOut([readOnly.handle], ({ client }) => swallowed(client.api.call('system.info'))),
      ];
      expect(results.flat().map(({ status }) => status)).toEqual(['SUCCESS', 'SUCCESS', 'SUCCESS']);
    });

    it('reports vm_create as unknown where a device call was lost after the machine was made', async () => {
      const call = vi.fn((method: string) =>
        method === 'vm.create'
          ? of({ id: 5, name: 'web', autostart: false })
          : throwError(() => new ConnectionLostError(method)),
      );
      const handle = { name: 'b', client: { api: { call } } as unknown as TrueNasApiClient };
      const args = {
        name: 'web',
        vcpus: 2,
        memory: 4096,
        zvol_name: 'tank/vms/web',
        zvol_volsize: 64 * 2 ** 30,
        nic_attach: 'br0',
      };
      const [result] = await fanOut([handle], (system) => vmCreate.execute({ system }, args), { mutation: true });
      expect(result.status === 'ERROR' && result.error.message).toBe(unknown('vm.device.create'));
    });
  });

  it('reports a system given up on even where the tool swallowed the failure', async () => {
    vi.useFakeTimers();
    try {
      const silent = { name: 'b', client: { api: { call: () => NEVER } } as unknown as TrueNasApiClient };
      const pending = fanOut([silent], async ({ client }) => {
        try {
          await firstValueFrom(client.api.call('system.info'));
        } catch {
          // A tool that reports a failed read as data, and carries on.
        }
        return 'section unavailable';
      });
      await vi.advanceTimersByTimeAsync(RESPONSE_DEADLINE_MS);
      const [result] = await pending;
      expect(result).toMatchObject({ system: 'b', status: 'ERROR' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves no timer behind once every system has answered', async () => {
    vi.useFakeTimers();
    try {
      await fanOut([system('a')], async () => 'done');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('marks a system whose started job failed, and does not count it as succeeded', async () => {
    const client = {
      api: {
        callAndGetJobId: () => of(42),
        trackJob: () => of({ id: 42, state: 'FAILED', error: 'pool is busy' }),
      },
    } as unknown as TrueNasApiClient;
    const results = await fanOut([system('a'), { name: 'b', client }], async ({ name, client: api }) =>
      name === 'a'
        ? 'done'
        : lastValueFrom(
            api.api.callAndGetJobId('pool.scrub.scrub', ['tank']).pipe(switchMap((id) => api.api.trackJob(id))),
          ),
    );
    expect(results[1]).toEqual({
      system: 'b',
      status: 'SUCCESS',
      value: { id: 42, state: 'FAILED', error: 'pool is busy' },
      jobFailures: ['Job 42 ended FAILED: pool is busy'],
    });
    expect(results.map(succeeded)).toEqual([true, false]);
    expect(succeeded({ system: 'c', status: 'ERROR', error: { message: 'x', errname: null, errno: null } })).toBe(
      false,
    );
  });

  it('extracts errname and errno when the thrown error carries them', async () => {
    const results = await fanOut([system('a')], async () => {
      throw Object.assign(new Error('Invalid argument'), { errname: 'EINVAL', errno: 22 });
    });
    expect(results).toEqual([
      {
        system: 'a',
        status: 'ERROR',
        error: { message: 'Invalid argument', errname: 'EINVAL', errno: 22 },
      },
    ]);
  });
});
