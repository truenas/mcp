import { describe, expect, it, vi } from 'vitest';
import { NEVER, of } from 'rxjs';
import { AuthError, AuthErrorCode, createTrueNasClient, TrueNasApiClient } from '@truenas/api-client';
import { SystemHandle } from '@/catalog/tool';
import { SystemSpec } from '@/interfaces';
import {
  connectAvailableSystems,
  connectSystems,
  defaultClientFactory,
  SystemRegistry,
} from '@/registry/system-registry';

// The error classes stay real: a failure's reason is classified by them.
vi.mock('@truenas/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@truenas/api-client')>()),
  createTrueNasClient: vi.fn(),
}));

const handle = (name: string): SystemHandle => ({
  name,
  client: { close: vi.fn() } as unknown as TrueNasApiClient,
});

const spec = (name: string): SystemSpec => ({
  name,
  hostnames: [`${name}.local`],
  username: 'admin',
  apiKey: 'key',
});

/** An unavailable entry; `retries` is whether anything can reconnect it. */
const down = (name: string, reason: unknown, retries = true) => ({
  name,
  reason,
  triedAt: expect.any(Number) as unknown,
  retryAt: retries ? (expect.any(Number) as unknown) : null,
});

describe('SystemRegistry', () => {
  it('reserves "all" as a system name', () => {
    const registry = new SystemRegistry();
    expect(() => registry.add(handle('all'))).toThrow(/reserved system name/);
  });

  it('treats ["all"] like the "all" wildcard', () => {
    const registry = new SystemRegistry();
    registry.add(handle('a'));
    registry.add(handle('b'));
    expect(registry.resolve(['all']).map((s) => s.name)).toEqual(['a', 'b']);
    expect(registry.resolve(['a', 'all']).map((s) => s.name)).toEqual(['a', 'b']);
  });

  it('rejects duplicate names', () => {
    const registry = new SystemRegistry();
    registry.add(handle('a'));
    expect(() => registry.add(handle('a'))).toThrow(/already registered/);
  });

  it('defaults to the single system when the selector is omitted', () => {
    const registry = new SystemRegistry();
    registry.add(handle('a'));
    expect(registry.resolve(undefined).map((s) => s.name)).toEqual(['a']);
  });

  it('requires a selector when several systems are registered', () => {
    const registry = new SystemRegistry();
    registry.add(handle('a'));
    registry.add(handle('b'));
    expect(() => registry.resolve(undefined)).toThrow(/specify "systems"/);
  });

  it('resolves "all", a single name, and a list of names', () => {
    const registry = new SystemRegistry();
    registry.add(handle('a'));
    registry.add(handle('b'));
    expect(registry.resolve('all').map((s) => s.name)).toEqual(['a', 'b']);
    expect(registry.resolve('b').map((s) => s.name)).toEqual(['b']);
    expect(registry.resolve(['b', 'a']).map((s) => s.name)).toEqual(['b', 'a']);
  });

  it('dedupes repeated names so a system is only targeted once', () => {
    const registry = new SystemRegistry();
    registry.add(handle('a'));
    registry.add(handle('b'));
    expect(registry.resolve(['a', 'a', 'b']).map((s) => s.name)).toEqual(['a', 'b']);
  });

  it('rejects an empty list of names', () => {
    const registry = new SystemRegistry();
    registry.add(handle('a'));
    expect(() => registry.resolve([])).toThrow(/must name at least one system/);
  });

  it('names unknown systems in the error', () => {
    const registry = new SystemRegistry();
    registry.add(handle('a'));
    expect(() => registry.resolve('nope')).toThrow(/Unknown system "nope"/);
  });

  it('never resolves to zero systems', () => {
    const registry = new SystemRegistry();
    expect(() => registry.resolve('all')).toThrow(/No systems are registered/);
    expect(() => registry.resolve(undefined)).toThrow(/No systems are registered/);
  });

  it('rejects selectors that are not names, lists of names, or "all"', () => {
    const registry = new SystemRegistry();
    registry.add(handle('a'));
    expect(() => registry.resolve(42)).toThrow(/Invalid "systems" value 42/);
    expect(() => registry.resolve({ name: 'a' })).toThrow(/Invalid "systems"/);
    expect(() => registry.resolve(['a', 7])).toThrow(/Invalid "systems"/);
  });

  it('closes every client on closeAll', () => {
    const registry = new SystemRegistry();
    const a = handle('a');
    const b = handle('b');
    registry.add(a);
    registry.add(b);
    registry.closeAll();
    expect(a.client.close).toHaveBeenCalled();
    expect(b.client.close).toHaveBeenCalled();
    expect(registry.names()).toEqual([]);
  });

  it('stops every kept console on closeAll, before closing the client', () => {
    const registry = new SystemRegistry();
    const a = handle('a');
    const b = handle('b');
    const stopAll = vi.fn();
    a.consoles = {
      attach: vi.fn(),
      kept: { state: vi.fn(), start: vi.fn(), read: vi.fn(), stop: vi.fn(), stopAll },
    };
    b.consoles = { attach: vi.fn() };
    registry.add(a);
    registry.add(b);
    registry.closeAll();
    expect(stopAll.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(a.client.close).mock.invocationCallOrder[0] as number,
    );
    expect(b.client.close).toHaveBeenCalled();
  });

  it('keeps an unavailable system addressable, and resolves it like any other', () => {
    const registry = new SystemRegistry();
    registry.add(handle('a'));
    registry.addUnavailable({ name: 'b', reason: 'connect ETIMEDOUT' });
    expect(registry.names()).toEqual(['a', 'b']);
    expect(registry.unavailable()).toEqual([down('b', 'connect ETIMEDOUT', false)]);
    expect(registry.resolve('all').map((s) => s.name)).toEqual(['a', 'b']);
    expect(registry.resolve('b')).toEqual([down('b', 'connect ETIMEDOUT', false)]);
    expect(() => registry.get('b')).toThrow(/"b" is not connected: connect ETIMEDOUT/);
  });

  it('reserves names for unavailable systems too', () => {
    const registry = new SystemRegistry();
    registry.add(handle('a'));
    expect(() => registry.addUnavailable({ name: 'a', reason: 'x' })).toThrow(/already registered/);
    expect(() => registry.addUnavailable({ name: 'all', reason: 'x' })).toThrow(/reserved/);
  });

  it('skips unavailable systems on closeAll, which hold no client', () => {
    const registry = new SystemRegistry();
    const a = handle('a');
    registry.add(a);
    registry.addUnavailable({ name: 'b', reason: 'x' });
    registry.closeAll();
    expect(a.client.close).toHaveBeenCalled();
    expect(registry.names()).toEqual([]);
  });

  it('closes remaining clients and clears even when a close throws', () => {
    const registry = new SystemRegistry();
    const a = handle('a');
    const b = handle('b');
    vi.mocked(a.client.close).mockImplementation(() => {
      throw new Error('socket already gone');
    });
    registry.add(a);
    registry.add(b);
    expect(() => registry.closeAll()).toThrow(AggregateError);
    expect(b.client.close).toHaveBeenCalled();
    expect(registry.names()).toEqual([]);
  });
});

describe('connectSystems', () => {
  it('registers every system from the provider', async () => {
    const registry = new SystemRegistry();
    await connectSystems(
      registry,
      { getSystems: async () => [spec('a'), spec('b')] },
      async () => ({ close: vi.fn() }) as unknown as TrueNasApiClient,
    );
    expect(registry.names()).toEqual(['a', 'b']);
  });

  it('gives each system its own client instance', async () => {
    const registry = new SystemRegistry();
    await connectSystems(
      registry,
      { getSystems: async () => [spec('a'), spec('b')] },
      async () => ({ close: vi.fn() }) as unknown as TrueNasApiClient,
    );
    expect(registry.get('a').client).not.toBe(registry.get('b').client);
  });

  it('rejects a reserved system name before connecting anything', async () => {
    const registry = new SystemRegistry();
    registry.add(handle('a'));
    const factory = vi.fn();
    await expect(
      connectSystems(
        registry,
        { getSystems: async () => [spec('b'), spec('all')] },
        factory as unknown as Parameters<typeof connectSystems>[2],
      ),
    ).rejects.toThrow(/reserved system name/);
    // Nothing connected, nothing leaked, registry untouched.
    expect(factory).not.toHaveBeenCalled();
    expect(registry.names()).toEqual(['a']);
  });

  it('rejects duplicate system names before connecting anything', async () => {
    const registry = new SystemRegistry();
    const factory = vi.fn();
    await expect(
      connectSystems(
        registry,
        { getSystems: async () => [spec('a'), spec('a')] },
        factory as unknown as Parameters<typeof connectSystems>[2],
      ),
    ).rejects.toThrow(/"a" is duplicated or already registered/);
    expect(factory).not.toHaveBeenCalled();
  });

  it('rejects names already registered from a prior call before connecting anything', async () => {
    const registry = new SystemRegistry();
    registry.add(handle('a'));
    const factory = vi.fn();
    await expect(
      connectSystems(
        registry,
        { getSystems: async () => [spec('b'), spec('a')] },
        factory as unknown as Parameters<typeof connectSystems>[2],
      ),
    ).rejects.toThrow(/"a" is duplicated or already registered/);
    expect(factory).not.toHaveBeenCalled();
    expect(registry.names()).toEqual(['a']);
  });

  it('aborts startup and closes connected clients when one system fails', async () => {
    const registry = new SystemRegistry();
    const connected = { close: vi.fn() } as unknown as TrueNasApiClient;
    await expect(
      connectSystems(
        registry,
        { getSystems: async () => [spec('good'), spec('bad')] },
        async (s) => {
          if (s.name === 'bad') {
            throw new Error('auth failed');
          }
          return connected;
        },
      ),
    ).rejects.toThrow(/bad: auth failed/);
    expect(connected.close).toHaveBeenCalled();
    expect(registry.names()).toEqual([]);
  });

  it('a throwing close during rollback does not mask the connect failure', async () => {
    const registry = new SystemRegistry();
    const connected = {
      close: vi.fn(() => {
        throw new Error('socket already gone');
      }),
    } as unknown as TrueNasApiClient;
    await expect(
      connectSystems(
        registry,
        { getSystems: async () => [spec('good'), spec('bad')] },
        async (s) => {
          if (s.name === 'bad') {
            throw new Error('auth failed');
          }
          return connected;
        },
      ),
    ).rejects.toThrow(/bad: auth failed/);
    // The rollback close was attempted, its throw was swallowed, and the
    // reported error is still the connect failure.
    expect(connected.close).toHaveBeenCalled();
    expect(registry.names()).toEqual([]);
  });

  it('leaves every system without a content reader when no factory is given', async () => {
    const registry = new SystemRegistry();
    await connectSystems(
      registry,
      { getSystems: async () => [spec('a')] },
      async () => ({ close: vi.fn() }) as unknown as TrueNasApiClient,
    );
    expect(registry.get('a').files).toBeUndefined();
  });

  it('attaches the content reader the factory builds, per system', async () => {
    const registry = new SystemRegistry();
    const seen: { name: string; hostnames: string[] }[] = [];
    const files = { readTail: vi.fn() };
    await connectSystems(
      registry,
      { getSystems: async () => [spec('a'), spec('b')] },
      async () => ({ close: vi.fn() }) as unknown as TrueNasApiClient,
      (target) => {
        seen.push(target);
        // Only "a" gets one: a factory may decline a system, and declining
        // must leave that system usable rather than unregistered.
        return target.name === 'a' ? files : undefined;
      },
    );
    // The factory sees how to address the system and not what it is
    // authenticated with — no apiKey, no username.
    expect(seen).toEqual([
      { name: 'a', hostnames: ['a.local'] },
      { name: 'b', hostnames: ['b.local'] },
    ]);
    expect(registry.get('a').files).toBe(files);
    expect(registry.get('b').files).toBeUndefined();
  });

  it('attaches the file transferer the factory builds, per system, beside no content reader', async () => {
    const registry = new SystemRegistry();
    const seen: { name: string; hostnames: string[] }[] = [];
    const transfers = { start: vi.fn(), list: vi.fn(), watch: vi.fn() };
    await connectAvailableSystems(
      registry,
      { getSystems: async () => [spec('a'), spec('b')] },
      async () => ({ close: vi.fn() }) as unknown as TrueNasApiClient,
      undefined,
      undefined,
      (target) => {
        seen.push(target);
        return target.name === 'b' ? transfers : undefined;
      },
    );
    expect(seen).toEqual([
      { name: 'a', hostnames: ['a.local'] },
      { name: 'b', hostnames: ['b.local'] },
    ]);
    expect(registry.get('b').transfers).toBe(transfers);
    expect(registry.get('b').files).toBeUndefined();
    expect(registry.get('b').consoles).toBeUndefined();
    // Absent, not a key holding undefined.
    expect('transfers' in registry.get('a')).toBe(false);
  });

  it('attaches the console seam the factory builds, per system, beside the content reader', async () => {
    const registry = new SystemRegistry();
    const seen: { name: string; hostnames: string[] }[] = [];
    const consoles = { attach: vi.fn() };
    await connectSystems(
      registry,
      { getSystems: async () => [spec('a'), spec('b')] },
      async () => ({ close: vi.fn() }) as unknown as TrueNasApiClient,
      undefined,
      (target) => {
        seen.push(target);
        return target.name === 'b' ? consoles : undefined;
      },
    );
    expect(seen).toEqual([
      { name: 'a', hostnames: ['a.local'] },
      { name: 'b', hostnames: ['b.local'] },
    ]);
    expect(registry.get('a').consoles).toBeUndefined();
    expect(registry.get('b').consoles).toBe(consoles);
    expect(registry.get('b').files).toBeUndefined();
  });

  it('treats a throwing console factory as a connect failure, closing the client', async () => {
    const registry = new SystemRegistry();
    const connected = { close: vi.fn() } as unknown as TrueNasApiClient;
    const unavailable = await connectAvailableSystems(
      registry,
      { getSystems: async () => [spec('a')] },
      async () => connected,
      undefined,
      () => {
        throw new Error('no console here');
      },
    );
    expect(unavailable).toEqual([down('a', expect.stringContaining('no console here'))]);
    expect(connected.close).toHaveBeenCalled();
  });

  it('treats a throwing content-reader factory as a connect failure, closing the client', async () => {
    const registry = new SystemRegistry();
    const connected = { close: vi.fn() } as unknown as TrueNasApiClient;
    await expect(
      connectSystems(
        registry,
        { getSystems: async () => [spec('a')] },
        async () => connected,
        () => {
          throw new Error('no base URL for this system');
        },
      ),
    ).rejects.toThrow(/a: no base URL for this system/);
    expect(connected.close).toHaveBeenCalled();
    expect(registry.names()).toEqual([]);
  });

  it('a throwing close after a failed content-reader factory does not mask it', async () => {
    const registry = new SystemRegistry();
    const connected = {
      close: vi.fn(() => {
        throw new Error('socket already gone');
      }),
    } as unknown as TrueNasApiClient;
    await expect(
      connectSystems(
        registry,
        { getSystems: async () => [spec('a')] },
        async () => connected,
        () => {
          throw new Error('no base URL for this system');
        },
      ),
    ).rejects.toThrow(/a: no base URL for this system/);
    expect(connected.close).toHaveBeenCalled();
    expect(registry.names()).toEqual([]);
  });

  it('cuts the API key out of a failure that quotes it', async () => {
    await expect(
      connectSystems(new SystemRegistry(), { getSystems: async () => [spec('a')] }, async () => {
        throw new Error('rejected key key for admin');
      }),
    ).rejects.toThrow('a: rejected [redacted] [redacted] for admin');
  });
});

describe('connectAvailableSystems', () => {
  const failOn =
    (failing: Record<string, unknown>) =>
    async (s: SystemSpec): Promise<TrueNasApiClient> => {
      if (s.name in failing) {
        throw failing[s.name];
      }
      return { close: vi.fn() } as unknown as TrueNasApiClient;
    };

  it('registers the systems that connect and keeps the rest as unavailable, in order', async () => {
    const registry = new SystemRegistry();
    const unavailable = await connectAvailableSystems(
      registry,
      { getSystems: async () => [spec('a'), spec('b'), spec('c')] },
      failOn({ b: new Error('connect ECONNREFUSED'), c: 'timed out' }),
    );
    expect(registry.names()).toEqual(['a', 'b', 'c']);
    expect(unavailable).toEqual([down('b', 'connect ECONNREFUSED'), down('c', 'timed out')]);
    expect(registry.get('a').client).toBeDefined();
  });

  it('closes nothing that connected when another system fails', async () => {
    const connected = { close: vi.fn() } as unknown as TrueNasApiClient;
    await connectAvailableSystems(
      new SystemRegistry(),
      { getSystems: async () => [spec('good'), spec('bad')] },
      async (s) => {
        if (s.name === 'bad') {
          throw new Error('auth failed');
        }
        return connected;
      },
    );
    expect(connected.close).not.toHaveBeenCalled();
  });

  it('cuts the API key out of the reason', async () => {
    const unavailable = await connectAvailableSystems(
      new SystemRegistry(),
      { getSystems: async () => [{ ...spec('a'), apiKey: 's3cret' }] },
      failOn({ a: new Error('bad key s3cret') }),
    );
    expect(unavailable).toEqual([down('a', 'bad key [redacted]')]);
  });

  it('names the cause of a failure it can classify', async () => {
    const unavailable = await connectAvailableSystems(
      new SystemRegistry(),
      { getSystems: async () => [{ ...spec('a'), apiKey: 's3cret' }] },
      failOn({
        a: new AuthError(AuthErrorCode.ApiKeyAuthFailed, 'Has the TrueNAS Connect API key been removed?'),
      }),
    );
    expect(unavailable[0].reason).toMatch(/^TrueNAS rejected the API key for user "admin"/);
  });

  it('refuses a host that is not a bare host[:port] without connecting it', async () => {
    const factory = vi.fn(failOn({}));
    const unavailable = await connectAvailableSystems(
      new SystemRegistry(),
      {
        getSystems: async () => [
          { ...spec('a'), hostnames: ['a.local', 'https://a.local'] },
          spec('b'),
        ],
      },
      factory,
    );
    expect(unavailable).toEqual([
      down('a', '"https://a.local" must be a bare host, without the URL scheme'),
    ]);
    expect(factory.mock.calls.map(([s]) => s.name)).toEqual(['b']);
  });

  it('leaves a reason alone when the API key is empty', async () => {
    const unavailable = await connectAvailableSystems(
      new SystemRegistry(),
      { getSystems: async () => [{ ...spec('a'), apiKey: '' }] },
      failOn({ a: new Error('no key') }),
    );
    expect(unavailable).toEqual([down('a', 'no key')]);
  });

  it('still rejects an invalid config before connecting anything', async () => {
    const factory = vi.fn();
    await expect(
      connectAvailableSystems(
        new SystemRegistry(),
        { getSystems: async () => [spec('a'), spec('a')] },
        factory as unknown as Parameters<typeof connectAvailableSystems>[2],
      ),
    ).rejects.toThrow(/duplicated/);
    expect(factory).not.toHaveBeenCalled();
  });
});

describe('defaultClientFactory', () => {
  const fakeClient = (responseType: string) => ({
    authenticator: {
      loginWithApiKey: vi.fn(() => of({ response_type: responseType })),
    },
    connection: { opened$: NEVER, closeConnection: NEVER },
    close: vi.fn(),
  });

  it('resolves when the login response is SUCCESS', async () => {
    const client = fakeClient('SUCCESS');
    vi.mocked(createTrueNasClient).mockResolvedValue(client as unknown as TrueNasApiClient);
    await expect(defaultClientFactory(spec('a'))).resolves.toBe(client);
    expect(client.close).not.toHaveBeenCalled();
  });

  it('rejects and closes the client on non-SUCCESS responses the authenticator does not throw on', async () => {
    const client = fakeClient('EXPIRED');
    vi.mocked(createTrueNasClient).mockResolvedValue(client as unknown as TrueNasApiClient);
    await expect(defaultClientFactory(spec('a'))).rejects.toThrow(
      /Authentication failed \(EXPIRED\)/,
    );
    expect(client.close).toHaveBeenCalled();
  });
});
