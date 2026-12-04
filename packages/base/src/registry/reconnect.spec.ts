import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTrueNasClient, TrueNasApiClient } from '@truenas/api-client';
import { createFakeClient } from '@truenas/api-client/testing';
import { SystemHandle } from '@/catalog/tool';
import { SystemSpec } from '@/interfaces';
import { RECONNECT_INTERVAL_MS, RECONNECT_TIMEOUT_MS } from '@/registry/reconnect';
import {
  ClientFactory,
  connectAvailableSystems,
  isUnavailable,
  ResolvedSystem,
  SystemRegistry,
  unavailableMessage,
} from '@/registry/system-registry';

// The error classes stay real: a failure's reason is classified by them.
vi.mock('@truenas/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@truenas/api-client')>()),
  createTrueNasClient: vi.fn(),
}));

const spec = (name: string): SystemSpec => ({
  name,
  hostnames: [`${name}.local`],
  username: 'admin',
  apiKey: `key-${name}`,
});

const plainClient = () => ({ close: vi.fn() }) as unknown as TrueNasApiClient;

/** Connects `names` through `factory`, each system with a content reader of its own. */
async function start(names: string[], factory: ClientFactory) {
  const registry = new SystemRegistry();
  const readers = vi.fn((_target: unknown, client: TrueNasApiClient) => ({
    readTail: vi.fn(),
    client,
  }));
  await connectAvailableSystems(registry, { getSystems: async () => names.map(spec) }, factory, readers);
  return { registry, readers };
}

async function current(registry: SystemRegistry, name: string): Promise<ResolvedSystem> {
  const [entry] = await registry.reconnect(registry.resolve(name));
  return entry as ResolvedSystem;
}

function reasonOf(entry: ResolvedSystem): string {
  if (!isUnavailable(entry)) throw new Error(`expected "${entry.name}" to be unavailable`);
  return entry.reason;
}

describe('SystemRegistry.reconnect', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('a system that failed at startup', () => {
    it('connects on a later call once the window has passed, side channels included', async () => {
      let up = false;
      const factory = vi.fn(async () => {
        if (!up) throw new Error('connect ECONNREFUSED');
        return plainClient();
      });
      const { registry, readers } = await start(['a'], factory);
      expect(readers).not.toHaveBeenCalled();

      up = true;
      await vi.advanceTimersByTimeAsync(RECONNECT_INTERVAL_MS);
      const entry = await current(registry, 'a');
      expect(isUnavailable(entry)).toBe(false);
      expect(factory).toHaveBeenCalledTimes(2);
      // The same side channels startup builds, over the new client.
      const handle = entry as SystemHandle;
      expect(readers).toHaveBeenCalledWith({ name: 'a', hostnames: ['a.local'] }, handle.client);
      expect(handle.files).toBeDefined();
      expect(registry.get('a')).toBe(handle);
      expect(registry.unavailable()).toEqual([]);

      // Connected now: later calls make no attempt.
      await vi.advanceTimersByTimeAsync(RECONNECT_INTERVAL_MS);
      expect(await current(registry, 'a')).toBe(handle);
      expect(factory).toHaveBeenCalledTimes(2);
    });

    it('stays down, trying no more than once per window and reporting the last failure in between', async () => {
      const factory = vi.fn(() => Promise.reject(new Error('connect ECONNREFUSED')));
      const { registry } = await start(['a'], factory);
      const startedAt = Date.now();

      await vi.advanceTimersByTimeAsync(RECONNECT_INTERVAL_MS - 1);
      const inside = await current(registry, 'a');
      expect(factory).toHaveBeenCalledTimes(1);
      expect(inside).toMatchObject({
        reason: 'connect ECONNREFUSED',
        triedAt: startedAt,
        retryAt: startedAt + RECONNECT_INTERVAL_MS,
      });

      await vi.advanceTimersByTimeAsync(1);
      const triedAgainAt = Date.now();
      const again = await current(registry, 'a');
      expect(factory).toHaveBeenCalledTimes(2);
      expect(again).toMatchObject({ triedAt: triedAgainAt, retryAt: triedAgainAt + RECONNECT_INTERVAL_MS });
      expect(registry.unavailable()).toEqual([again]);

      await current(registry, 'a');
      expect(factory).toHaveBeenCalledTimes(2);
    });

    it('shares one attempt between calls that arrive while it runs', async () => {
      let answer: (client: TrueNasApiClient) => void = () => undefined;
      const factory = vi
        .fn<ClientFactory>()
        .mockRejectedValueOnce(new Error('connect ECONNREFUSED'))
        .mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
      const { registry } = await start(['a'], factory);
      await vi.advanceTimersByTimeAsync(RECONNECT_INTERVAL_MS);

      const first = current(registry, 'a');
      const second = current(registry, 'a');
      await vi.advanceTimersByTimeAsync(0);
      answer(plainClient());
      const [one, two] = await Promise.all([first, second]);
      expect(one).toBe(two);
      expect(isUnavailable(one)).toBe(false);
      expect(factory).toHaveBeenCalledTimes(2);
    });

    it('gives up on an attempt after the connect timeout, and closes a client that arrives later', async () => {
      const late = plainClient();
      let answer: (client: TrueNasApiClient) => void = () => undefined;
      const factory = vi
        .fn<ClientFactory>()
        .mockRejectedValueOnce(new Error('connect ECONNREFUSED'))
        .mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
      const { registry } = await start(['a'], factory);
      await vi.advanceTimersByTimeAsync(RECONNECT_INTERVAL_MS);

      const pending = current(registry, 'a');
      await vi.advanceTimersByTimeAsync(RECONNECT_TIMEOUT_MS);
      expect(reasonOf(await pending)).toBe('connecting did not finish within 10s');

      answer(late);
      await vi.advanceTimersByTimeAsync(0);
      expect(late.close).toHaveBeenCalled();
      expect(isUnavailable(registry.resolve('a')[0] as ResolvedSystem)).toBe(true);
    });

    it('closes a client that connects after the registry was closed', async () => {
      const late = plainClient();
      let answer: (client: TrueNasApiClient) => void = () => undefined;
      const factory = vi
        .fn<ClientFactory>()
        .mockRejectedValueOnce(new Error('connect ECONNREFUSED'))
        .mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
      const { registry } = await start(['a'], factory);
      await vi.advanceTimersByTimeAsync(RECONNECT_INTERVAL_MS);

      const pending = current(registry, 'a');
      await vi.advanceTimersByTimeAsync(0);
      registry.closeAll();
      answer(late);
      expect(isUnavailable(await pending)).toBe(true);
      expect(late.close).toHaveBeenCalled();
      expect(registry.names()).toEqual([]);
    });

    it('words the reason through the connect-failure wording, without the API key', async () => {
      const factory = vi.fn((s: SystemSpec) => Promise.reject(new Error(`rejected ${s.apiKey}`)));
      const { registry } = await start(['a'], factory);
      await vi.advanceTimersByTimeAsync(RECONNECT_INTERVAL_MS);
      expect(reasonOf(await current(registry, 'a'))).toBe('rejected [redacted]');
    });

    it('bounds a reconnect handed to addUnavailable that never settles', async () => {
      const registry = new SystemRegistry();
      registry.addUnavailable({ name: 'a', reason: 'connect ECONNREFUSED' }, () => new Promise(() => undefined));
      await vi.advanceTimersByTimeAsync(RECONNECT_INTERVAL_MS);
      const pending = current(registry, 'a');
      await vi.advanceTimersByTimeAsync(RECONNECT_TIMEOUT_MS);
      expect(reasonOf(await pending)).toBe('connecting did not finish within 10s');
    });

    it('is never tried where nothing can reconnect it, and says so', async () => {
      const registry = new SystemRegistry();
      const entry = registry.addUnavailable({ name: 'a', reason: 'connect ECONNREFUSED' });
      await vi.advanceTimersByTimeAsync(RECONNECT_INTERVAL_MS * 3);
      expect(await current(registry, 'a')).toBe(entry);
      expect(unavailableMessage(entry)).toMatch(/and nothing tries again\.$/);
    });
  });

  describe('a system that loses its connection', () => {
    /** A client connected through the default factory, over the api-client's own fakes. */
    async function connected() {
      const client = createFakeClient({ version: 'v25.10.0', authenticated: false });
      vi.mocked(createTrueNasClient).mockResolvedValueOnce(client as unknown as TrueNasApiClient);
      client.authenticator.succeedNextLogin();
      const registry = new SystemRegistry();
      await connectAvailableSystems(registry, { getSystems: async () => [spec('a')] });
      return { client, registry, handle: registry.get('a') };
    }

    it('answers a healthy system as it is, with no request sent', async () => {
      const { client, registry, handle } = await connected();
      const sent = client.connection.sent.length;
      expect(await current(registry, 'a')).toBe(handle);
      expect(client.connection.sent).toHaveLength(sent);
      client.close();
    });

    it('is reported unreachable, tried once per window, and works again once its client is back', async () => {
      const { client, registry, handle } = await connected();
      client.connection.simulateClose();

      const pending = current(registry, 'a');
      await vi.advanceTimersByTimeAsync(RECONNECT_TIMEOUT_MS);
      const lost = await pending;
      expect(reasonOf(lost)).toMatch(/^the connection was lost and did not come back within 10s/);
      expect(registry.unavailable()).toEqual([lost]);

      // Inside the window: the last failure, at once.
      expect(await current(registry, 'a')).toBe(lost);

      // The client reconnects and logs in again on its own; the next call finds it.
      client.authenticator.succeedNextLogin();
      client.connection.simulateOpen();
      await vi.advanceTimersByTimeAsync(0);
      expect(await current(registry, 'a')).toBe(handle);
      expect(registry.unavailable()).toEqual([]);
      client.close();
    });

    it('waits for a client that comes back during the attempt', async () => {
      const { client, registry, handle } = await connected();
      client.connection.simulateClose();

      const pending = current(registry, 'a');
      await vi.advanceTimersByTimeAsync(RECONNECT_TIMEOUT_MS / 2);
      client.authenticator.succeedNextLogin();
      client.connection.simulateOpen();
      await vi.advanceTimersByTimeAsync(0);
      expect(await pending).toBe(handle);
      client.close();
    });

    it('says the login is what failed when the socket is back but the session is not', async () => {
      const { client, registry } = await connected();
      client.connection.simulateClose();
      client.authenticator.failNextLogin();
      client.connection.simulateOpen();
      await vi.advanceTimersByTimeAsync(0);
      // keepAuthenticated's next login, inside the attempt, is refused too.
      client.authenticator.failNextLogin();

      const pending = current(registry, 'a');
      await vi.advanceTimersByTimeAsync(RECONNECT_TIMEOUT_MS);
      expect(reasonOf(await pending)).toMatch(/did not accept the login again within 10s/);
      client.close();
    });

    it('reads the same as a system that failed at startup', async () => {
      const { client, registry } = await connected();
      client.connection.simulateClose();
      const pending = current(registry, 'a');
      await vi.advanceTimersByTimeAsync(RECONNECT_TIMEOUT_MS);
      const lost = await pending;
      if (!isUnavailable(lost)) throw new Error('expected it to be unavailable');
      expect(unavailableMessage(lost)).toMatch(
        /^System "a" is not connected: the connection was lost .*\. Nothing was sent to it\. Connecting it was last tried at \S+Z; a call to it from \S+Z on tries again\.$/,
      );
      client.close();
    });
  });
});
