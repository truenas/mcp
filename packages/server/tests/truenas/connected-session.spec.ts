import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  ConfirmationService,
  createDefaultCatalog,
  type SystemHandle,
  SystemRegistry,
  ToolExecutor,
} from '@truenas/mcp-base';
import { describe, expect, it, vi } from 'vitest';
import { createServer } from '@/server';
import { openConnected } from './connected-session';
import { RATE_LIMIT_RETRY_MS, RATE_LIMIT_WINDOW_MS, type RetryDeps } from './rate-limit';
import { SYSTEM } from './session';

const REFUSED = '[EBUSY] Rate Limit Exceeded';

/** A clock that moves only when slept on. */
function clock(): RetryDeps {
  let now = 0;
  return {
    now: () => now,
    sleep: (ms) => {
      now += ms;
      return Promise.resolve();
    },
  };
}

interface Session {
  client: Client;
  id: number;
}

/**
 * Sessions with the real server in process, so its own wording of an
 * unavailable system is what is judged. The nth one's system failed to
 * connect for `reasons(n)`, or connected where that is null.
 */
function sessions(reasons: (n: number) => string | null) {
  const live = new Set<number>();
  /** How many sessions were open as each one started. */
  const liveAtOpen: number[] = [];
  const open = vi.fn(async (): Promise<Session> => {
    const id = liveAtOpen.length;
    liveAtOpen.push(live.size);
    const registry = new SystemRegistry();
    const reason = reasons(id);
    if (reason === null) {
      registry.add({ name: SYSTEM, client: {} } as SystemHandle);
    } else {
      registry.addUnavailable({ name: SYSTEM, reason });
    }
    const catalog = createDefaultCatalog();
    const confirmations = new ConfirmationService();
    const server = createServer({
      catalog,
      confirmations,
      executor: new ToolExecutor({ catalog, registry, confirmations }),
    });
    const client = new Client({ name: 'connected-session-spec', version: '0.0.0' }, {});
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    live.add(id);
    return { client, id };
  });
  const close = vi.fn(async (session: Session): Promise<void> => {
    await session.client.close();
    live.delete(session.id);
  });
  return { open, close, live, liveAtOpen };
}

describe('openConnected', () => {
  it('hands over a session whose system connected, opening no other', async () => {
    const { open, close } = sessions(() => null);
    await expect(openConnected(open, close, clock())).resolves.toMatchObject({ id: 0 });
    expect(open).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
  });

  it('closes a session refused by the rate limit before opening another', async () => {
    const { open, close, live, liveAtOpen } = sessions((n) => (n < 2 ? REFUSED : null));
    const deps = clock();
    await expect(openConnected(open, close, deps)).resolves.toMatchObject({ id: 2 });
    expect(liveAtOpen).toEqual([0, 0, 0]);
    expect([...live]).toEqual([2]);
    expect(deps.now()).toBe(2 * RATE_LIMIT_RETRY_MS);
  });

  it('gives up after one window with the first refusal, leaving none open', async () => {
    const { open, close, live } = sessions((n) => `${REFUSED} (login ${n})`);
    const deps = clock();
    await expect(openConnected(open, close, deps)).rejects.toThrow(
      `System "${SYSTEM}" is not connected: ${REFUSED} (login 0)`,
    );
    expect(deps.now()).toBe(RATE_LIMIT_WINDOW_MS);
    expect(open).toHaveBeenCalledTimes(RATE_LIMIT_WINDOW_MS / RATE_LIMIT_RETRY_MS + 1);
    expect(live.size).toBe(0);
  });

  it('hands over a session whose system is not connected for another reason', async () => {
    const { open, close } = sessions(() => 'Authentication failed (EXPIRED)');
    await expect(openConnected(open, close, clock())).resolves.toMatchObject({ id: 0 });
    expect(open).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
  });

  it('closes a session that cannot be asked, and does not retry it', async () => {
    const { open, close, live } = sessions(() => null);
    const broken = async (): Promise<Session> => {
      const session = await open();
      vi.spyOn(session.client, 'callTool').mockRejectedValue(new Error('Connection closed'));
      return session;
    };
    await expect(openConnected(broken, close, clock())).rejects.toThrow('Connection closed');
    expect(open).toHaveBeenCalledTimes(1);
    expect(live.size).toBe(0);
  });
});
