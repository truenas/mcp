import { describe, expect, it, vi } from 'vitest';
import {
  isRateLimited,
  RATE_LIMIT_RETRY_MS,
  RATE_LIMIT_WINDOW_MS,
  retryRateLimited,
  type RetryDeps,
} from './rate-limit';

/** As the client's login throws it: a plain Error with the middleware's reason. */
const refusal = (): Error => new Error('[EBUSY] Rate Limit Exceeded');

/** A clock that moves only when slept on, recording each sleep. */
function clock(): RetryDeps & { slept: number[] } {
  let now = 0;
  const slept: number[] = [];
  return {
    slept,
    now: () => now,
    sleep: (ms) => {
      slept.push(ms);
      now += ms;
      return Promise.resolve();
    },
  };
}

describe('isRateLimited', () => {
  it('recognises the refusal as the login reports it, and as a call reports it', () => {
    expect(isRateLimited(refusal())).toBe(true);
    expect(isRateLimited(Object.assign(new Error('Rate Limit Exceeded'), { errname: 'EBUSY' }))).toBe(true);
  });

  it('does not take another EBUSY, another error or a non-error for it', () => {
    expect(isRateLimited(new Error('[EBUSY] catalog sync already running'))).toBe(false);
    expect(isRateLimited(Object.assign(new Error('Rate Limit Exceeded'), { errname: 'EPERM' }))).toBe(false);
    expect(isRateLimited(new Error('TrueNAS authentication failed'))).toBe(false);
    expect(isRateLimited('[EBUSY] Rate Limit Exceeded')).toBe(false);
    expect(isRateLimited(null)).toBe(false);
  });
});

describe('retryRateLimited', () => {
  it('tries a login refused by the rate limit again, and passes when it succeeds', async () => {
    const deps = clock();
    const login = vi.fn().mockRejectedValueOnce(refusal()).mockResolvedValueOnce('signed in');
    await expect(retryRateLimited(login, deps)).resolves.toBe('signed in');
    expect(login).toHaveBeenCalledTimes(2);
    expect(deps.slept).toEqual([RATE_LIMIT_RETRY_MS]);
  });

  it('does not retry any other failure', async () => {
    const deps = clock();
    const other = new Error('TrueNAS authentication failed');
    const login = vi.fn().mockRejectedValue(other);
    await expect(retryRateLimited(login, deps)).rejects.toBe(other);
    expect(login).toHaveBeenCalledTimes(1);
    expect(deps.slept).toEqual([]);
  });

  it('stops retrying when a retry fails some other way', async () => {
    const deps = clock();
    const other = new Error('connection closed');
    const login = vi.fn().mockRejectedValueOnce(refusal()).mockRejectedValueOnce(other);
    await expect(retryRateLimited(login, deps)).rejects.toBe(other);
    expect(login).toHaveBeenCalledTimes(2);
  });

  it('gives up one window after the first refusal, with that refusal', async () => {
    const deps = clock();
    const first = refusal();
    const login = vi.fn().mockRejectedValueOnce(first).mockRejectedValue(refusal());
    await expect(retryRateLimited(login, deps)).rejects.toBe(first);
    expect(login).toHaveBeenCalledTimes(RATE_LIMIT_WINDOW_MS / RATE_LIMIT_RETRY_MS + 1);
    expect(deps.now()).toBe(RATE_LIMIT_WINDOW_MS);
  });
});
