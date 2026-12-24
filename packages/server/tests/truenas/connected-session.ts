import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { isRateLimited, type RetryDeps, retryRateLimited } from './rate-limit';
import { SYSTEM } from './session';
import { checkResult } from './sweep';

/**
 * Opens a dist/cli.js session with `open`, and while the server's own login
 * is refused by the middleware's rate limit, closes it and opens another, for
 * up to one window (rate-limit.ts); then rejects with the first refusal. The
 * server tries a system again only 30 seconds after a failed login, so a new
 * process is the sooner way in. A system not connected for any other reason
 * is handed over as it is, for the spec's first call to fail on.
 */
export async function openConnected<T extends { client: Client }>(
  open: () => Promise<T>,
  close: (session: T) => Promise<void>,
  deps?: RetryDeps,
): Promise<T> {
  return retryRateLimited(async () => {
    const session = await open();
    try {
      await assertNotRateLimited(session.client);
    } catch (error) {
      await close(session);
      throw error;
    }
    return session;
  }, deps);
}

/** Asked of the server rather than read from its stderr, a separate pipe
 * that may lag behind `client.connect`. */
async function assertNotRateLimited(client: Client): Promise<void> {
  const status = (await client.callTool({
    name: 'systems_connection_status',
    arguments: { systems: SYSTEM },
  })) as CallToolResult;
  const outcome = checkResult(status, SYSTEM, false);
  if ('failure' in outcome) {
    const refusal = new Error(outcome.failure);
    if (isRateLimited(refusal)) {
      throw refusal;
    }
  }
}
