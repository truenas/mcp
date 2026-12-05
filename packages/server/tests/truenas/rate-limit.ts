/**
 * The middleware allows each unauthenticated method, login included, 20 calls
 * per remote address in a fixed 60-second window, and refuses the rest with
 * EBUSY "Rate Limit Exceeded" (truenas/middleware `utils/rate_limit/cache.py`).
 * Every tier-4 spec logs in from the runner's one address, so a login that
 * lands in a full window is waited out rather than failing the spec.
 */

/** One rate-limit window: a refusal is tried again until this long after it. */
export const RATE_LIMIT_WINDOW_MS = 60_000;

/** The pause between tries; the middleware already sleeps 1-10 s before refusing. */
export const RATE_LIMIT_RETRY_MS = 2_000;

export interface RetryDeps {
  now(): number;
  sleep(ms: number): Promise<void>;
}

const realDeps: RetryDeps = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * Whether a rejection is the middleware's rate limit. The client's login
 * throws a plain Error carrying only the reason, `[EBUSY] Rate Limit Exceeded`;
 * a call's error carries `errname` as well.
 */
export function isRateLimited(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const { message, errname } = error as { message?: unknown; errname?: unknown };
  if (typeof message !== 'string' || !message.includes('Rate Limit Exceeded')) {
    return false;
  }
  return errname === 'EBUSY' || message.includes('[EBUSY]');
}

/**
 * Runs `attempt`, and while it is refused by the rate limit, runs it again
 * every {@link RATE_LIMIT_RETRY_MS} for up to one window from the first
 * refusal; then rejects with that first refusal. Any other failure rejects at
 * once.
 */
export async function retryRateLimited<T>(attempt: () => Promise<T>, deps: RetryDeps = realDeps): Promise<T> {
  let first: { error: unknown; at: number } | undefined;
  for (;;) {
    try {
      return await attempt();
    } catch (error) {
      if (!isRateLimited(error)) {
        throw error;
      }
      first ??= { error, at: deps.now() };
      if (deps.now() - first.at >= RATE_LIMIT_WINDOW_MS) {
        throw first.error;
      }
    }
    await deps.sleep(RATE_LIMIT_RETRY_MS);
  }
}
