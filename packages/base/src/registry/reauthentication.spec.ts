import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTrueNasClient, TrueNasApiClient } from '@truenas/api-client';
import { createFakeClient } from '@truenas/api-client/testing';
import { SystemSpec } from '@/interfaces';
import { defaultClientFactory } from '@/registry/system-registry';

vi.mock('@truenas/api-client', () => ({ createTrueNasClient: vi.fn() }));

const spec = (name: string): SystemSpec => ({
  name,
  hostnames: [`${name}.local`],
  username: 'admin',
  apiKey: `key-${name}`,
});

/**
 * A client connected through `defaultClientFactory`, over the api-client's own
 * fakes: the socket and the login answers are scripted, and the client's own
 * relogin on reconnect runs as it does against a system.
 */
async function connect(name: string) {
  const client = createFakeClient({ version: 'v25.10.0', authenticated: false });
  vi.mocked(createTrueNasClient).mockResolvedValueOnce(client as unknown as TrueNasApiClient);
  client.authenticator.succeedNextLogin();
  await defaultClientFactory(spec(name));
  expect(client.authenticated).toBe(true);
  return client;
}

type Client = Awaited<ReturnType<typeof connect>>;

/** The system reboots: the socket drops, and the first login on the new one is rejected. */
async function rebootRejectingRelogin(client: Client) {
  client.connection.simulateClose();
  expect(client.authenticated).toBe(false);
  client.authenticator.failNextLogin();
  client.connection.simulateOpen();
  await vi.advanceTimersByTimeAsync(0);
  expect(client.authenticated).toBe(false);
}

describe('re-authentication after a system comes back (truenas-mcp#28)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('logs in again when the relogin on the new socket is rejected', async () => {
    const client = await connect('a');
    await rebootRejectingRelogin(client);
    expect(client.authenticator.logins).toHaveLength(2);

    client.authenticator.succeedNextLogin();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(client.authenticated).toBe(true);
    expect(client.authenticator.logins).toHaveLength(3);
    expect(client.authenticator.logins[2]).toEqual({ mechanism: 'API_KEY_PLAIN', credential: 'admin' });
    client.close();
  });

  it('keeps trying while the system refuses, and stops once one succeeds', async () => {
    const client = await connect('a');
    await rebootRejectingRelogin(client);

    client.authenticator.failNextLogin();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(client.authenticated).toBe(false);
    expect(client.authenticator.logins).toHaveLength(3);

    client.authenticator.succeedNextLogin();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(client.authenticated).toBe(true);
    expect(client.authenticator.logins).toHaveLength(4);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(client.authenticator.logins).toHaveLength(4);
    client.close();
  });

  it('adds no login when the client relogs on its own', async () => {
    const client = await connect('a');
    client.connection.simulateClose();
    client.authenticator.succeedNextLogin();
    client.connection.simulateOpen();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(client.authenticated).toBe(true);
    expect(client.authenticator.logins).toHaveLength(2);
    client.close();
  });

  it('does not log in while the socket is down', async () => {
    const client = await connect('a');
    client.connection.simulateClose();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(client.authenticator.logins).toHaveLength(1);
    client.close();
  });

  it('stops once the client is closed', async () => {
    const client = await connect('a');
    await rebootRejectingRelogin(client);
    client.close();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(client.authenticator.logins).toHaveLength(2);
  });

  it('leaves the other systems alone', async () => {
    const rebooted = await connect('a');
    const other = await connect('b');
    await rebootRejectingRelogin(rebooted);

    rebooted.authenticator.succeedNextLogin();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(rebooted.authenticated).toBe(true);
    expect(other.authenticated).toBe(true);
    expect(other.authenticator.logins).toHaveLength(1);
    rebooted.close();
    other.close();
  });
});
