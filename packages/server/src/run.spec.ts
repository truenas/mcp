import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { TrueNasApiClient } from '@truenas/api-client';
import { Role, type ClientFactory } from '@truenas/mcp-base';
import { getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { describe, expect, it, vi } from 'vitest';
import { parseConfig, type ServerConfig } from '@/config';
import { runServer } from '@/run';
import type { ServerDeps } from '@/server';
import { fixtureFingerprint, startTlsServer } from '../tests/helpers/tls-server';

/**
 * runServer is process wiring and is exercised for real by subprocess tests
 * (cli.spec.ts, and the tier-2 fixtures). The one thing those cannot see
 * cheaply is the wire between config and createServer — in particular that
 * `requireElicitation` crosses it, since config.spec.ts covers parsing and
 * server.spec.ts covers behavior but neither covers the hand-off. createServer
 * is mocked here so nothing touches real stdio.
 */

const { captured } = vi.hoisted(() => ({ captured: [] as ServerDeps[] }));

vi.mock('@/server', () => ({
  createServer: (deps: ServerDeps): Server => {
    captured.push(deps);
    // runServer only assigns onclose and awaits connect; nothing must touch
    // the real stdio transport it is handed.
    return { connect: vi.fn().mockResolvedValue(undefined), onclose: undefined } as unknown as Server;
  },
}));

function config(requireElicitation?: boolean): ServerConfig {
  return {
    systems: [{ name: 'a', hostnames: ['192.0.2.1'], username: 'u', apiKey: 'k' }],
    ...(requireElicitation !== undefined ? { requireElicitation } : {}),
  };
}

const healthyFactory: ClientFactory = () =>
  Promise.resolve({ close: vi.fn() } as unknown as TrueNasApiClient);

/** Runs runServer with a fake factory, restoring the shutdown handlers it adds. */
async function run(
  cfg: ServerConfig,
  clientFactory: ClientFactory = healthyFactory,
  stderr: string[] = [],
): Promise<ServerDeps> {
  const before = {
    SIGINT: process.listeners('SIGINT'),
    SIGTERM: process.listeners('SIGTERM'),
  };
  const stdinBefore = process.stdin.listeners('end');
  const errorSpy = vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
    stderr.push(parts.map(String).join(' '));
  });
  try {
    await runServer(cfg, { configPath: '/dev/null/config.json', clientFactory });
  } finally {
    errorSpy.mockRestore();
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      for (const listener of process.listeners(signal)) {
        if (!before[signal].includes(listener)) {
          process.removeListener(signal, listener);
        }
      }
    }
    // Ending the worker's stdin must not exit it.
    for (const listener of process.stdin.listeners('end')) {
      if (!stdinBefore.includes(listener)) {
        process.stdin.removeListener('end', listener as () => void);
      }
    }
  }
  const deps = captured.pop();
  expect(deps).toBeDefined();
  return deps as ServerDeps;
}

describe('runServer — config to createServer wire', () => {
  it('passes requireElicitation: true through', async () => {
    const deps = await run(config(true));
    expect(deps.requireElicitation).toBe(true);
  });

  it('passes the explicit false opt-in through', async () => {
    const deps = await run(config(false));
    expect(deps.requireElicitation).toBe(false);
  });

  it('omits the key entirely when the config leaves it unset, so the default-deny applies', async () => {
    const deps = await run(config());
    // Absent, not `undefined`: createServer must see no key at all so its own
    // default (refuse) governs.
    expect('requireElicitation' in deps).toBe(false);
  });

  it('lists for Full and passes no allowlist when the config sets neither', async () => {
    const deps = await run(config());
    expect(deps.listRole).toBe(Role.Full);
    expect('toolAllowlist' in deps).toBe(false);
  });

  it('passes readOnly and the tools allowlist through', async () => {
    const deps = await run({ ...config(), readOnly: true, tools: ['system_info'] });
    expect(deps.listRole).toBe(Role.ReadOnly);
    expect(deps.toolAllowlist).toEqual(['system_info']);
  });

  it("gives the executor a role mapper that refuses a read-only system's mutating call", async () => {
    const deps = await run({
      systems: [{ name: 'a', hostnames: ['192.0.2.1'], username: 'u', apiKey: 'k', readOnly: true }],
    });
    await expect(
      deps.executor.execute('dataset_create', { systems: ['a'], name: 'tank/x' }),
    ).rejects.toThrow(/requires role "full" .* "a" has "read_only"/);
  });
});

describe('runServer — no systems configured', () => {
  it('starts, lists for Full so new_nas is offered, and reports that it has no systems', async () => {
    const stderr: string[] = [];
    const deps = await run({ systems: [] }, healthyFactory, stderr);
    expect(deps.listRole).toBe(Role.Full);
    expect(deps.newNas).toBeDefined();
    expect(deps.hasSystems?.()).toBe(false);
    expect(stderr.join('\n')).toMatch(/serving no systems/);
  });
});

describe('runServer — a system that cannot connect', () => {
  const twoSystems: ServerConfig = {
    systems: [
      { name: 'good', hostnames: ['192.0.2.1'], username: 'u', apiKey: 'k-good' },
      { name: 'bad', hostnames: ['192.0.2.2'], username: 'u', apiKey: 'k-bad' },
    ],
  };
  const badRefuses: ClientFactory = (spec) =>
    spec.name === 'bad'
      ? Promise.reject(new Error(`connect ECONNREFUSED 192.0.2.2:443 (key ${spec.apiKey})`))
      : healthyFactory(spec);

  it('still starts, and answers calls aimed at it with why it is not connected', async () => {
    const stderr: string[] = [];
    const deps = await run(twoSystems, badRefuses, stderr);

    const outcome = await deps.executor.execute('systems_connection_status', { systems: 'all' });
    expect(outcome).toMatchObject({
      type: 'RESULTS',
      results: [
        { system: 'good', status: 'SUCCESS', value: { connected: true } },
        { system: 'bad', status: 'ERROR' },
      ],
    });
    const [, bad] = outcome.type === 'RESULTS' ? outcome.results : [];
    const message = bad?.status === 'ERROR' ? bad.error.message : '';
    expect(message).toMatch(/ECONNREFUSED/);
    // The credential never reaches a tool result, nor the startup log.
    expect(message).not.toMatch(/k-bad/);
    expect(stderr.join('\n')).not.toMatch(/k-bad/);
    expect(stderr.join('\n')).toMatch(/bad.*ECONNREFUSED/);
  });

  it('connects with a key read from the environment, and redacts it from the reason like a configured one', async () => {
    const fromEnv = parseConfig(
      JSON.stringify({
        systems: [
          { name: 'good', host: '192.0.2.1', username: 'u', apiKeyEnv: 'GOOD_KEY' },
          { name: 'bad', host: '192.0.2.2', username: 'u', apiKeyEnv: 'BAD_KEY' },
        ],
      }),
      'config',
      { GOOD_KEY: 'env-good', BAD_KEY: 'env-bad' },
    );
    const factory = vi.fn<ClientFactory>((spec) =>
      spec.name === 'bad'
        ? Promise.reject(new Error(`connect ECONNREFUSED 192.0.2.2:443 (key ${spec.apiKey})`))
        : healthyFactory(spec),
    );
    const stderr: string[] = [];
    const deps = await run(fromEnv, factory, stderr);
    expect(factory).toHaveBeenCalledWith(expect.objectContaining({ name: 'good', apiKey: 'env-good' }));
    const outcome = await deps.executor.execute('systems_connection_status', { systems: ['bad'] });
    const [bad] = outcome.type === 'RESULTS' ? outcome.results : [];
    const message = bad?.status === 'ERROR' ? bad.error.message : '';
    expect(message).toMatch(/ECONNREFUSED/);
    expect(message).not.toMatch(/env-bad/);
    expect(stderr.join('\n')).toMatch(/bad.*ECONNREFUSED/);
    expect(stderr.join('\n')).not.toMatch(/env-bad/);
  });

  it("gives a system its pin's refusal as the reason, not the client's network error", async () => {
    const server = await startTlsServer('a');
    const before = getGlobalDispatcher();
    try {
      const pinned: ServerConfig = {
        systems: [
          {
            name: 'nas',
            hostnames: [server.host],
            username: 'u',
            apiKey: 'k',
            tlsFingerprint: fixtureFingerprint('b'),
          },
        ],
      };
      // What the client does: a request it reports as a bare network error.
      const factory: ClientFactory = async () => {
        await fetch(`https://${server.host}/api/versions`).catch(() => undefined);
        throw new TypeError('Cannot reach host');
      };
      const stderr: string[] = [];
      const deps = await run(pinned, factory, stderr);
      const outcome = await deps.executor.execute('systems_connection_status', { systems: 'all' });
      const [result] = outcome.type === 'RESULTS' ? outcome.results : [];
      expect(result?.status === 'ERROR' && result.error.message).toMatch(
        /The TLS certificate of "nas" at 127\.0\.0\.1:\d+ has changed/,
      );
      expect(stderr.join('\n')).toMatch(/"nas" is not connected: The TLS certificate/);
    } finally {
      // runServer never restores the dispatcher it installs.
      setGlobalDispatcher(before);
      await server.close();
    }
  });

  it('still starts when no system connects', async () => {
    const deps = await run(twoSystems, () => Promise.reject(new Error('Authentication failed (AUTH_ERR)')));
    const outcome = await deps.executor.execute('systems_connection_status', { systems: 'all' });
    expect(outcome.type === 'RESULTS' && outcome.results.map((r) => r.status)).toEqual([
      'ERROR',
      'ERROR',
    ]);
  });
});
