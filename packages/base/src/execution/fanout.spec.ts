import { describe, expect, it, vi } from 'vitest';
import { TrueNasApiClient } from '@truenas/api-client';
import { firstValueFrom, NEVER } from 'rxjs';
import { fanOut } from '@/execution/fanout';

const RESPONSE_DEADLINE_MS = 30_000;
import { SystemHandle } from '@/catalog/tool';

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
