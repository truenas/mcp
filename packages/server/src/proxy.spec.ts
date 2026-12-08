import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { EnvHttpProxyAgent, getGlobalDispatcher, ProxyAgent, setGlobalDispatcher } from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bypassesProxy,
  installSocksProxy,
  maskProxyUrl,
  proxyNotes,
  socksProxy,
  socksProxyOf,
  type SocksInstall,
} from '@/proxy';
import { startConnectProxy } from '../tests/helpers/connect-proxy';
import { startSocksProxy, type SocksServer } from '../tests/helpers/socks-proxy';
import { startTlsServer, type TlsServer } from '../tests/helpers/tls-server';

const VARIABLES = [
  'https_proxy',
  'HTTPS_PROXY',
  'http_proxy',
  'HTTP_PROXY',
  'all_proxy',
  'ALL_PROXY',
  'no_proxy',
  'NO_PROXY',
  'NODE_USE_ENV_PROXY',
  'NODE_OPTIONS',
];

beforeEach(() => {
  for (const name of VARIABLES) {
    vi.stubEnv(name, undefined);
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('socksProxy', () => {
  it('is undefined where no proxy, or no SOCKS proxy, is named', () => {
    expect(socksProxy()).toBeUndefined();
    vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:3128');
    vi.stubEnv('ALL_PROXY', 'socks5://127.0.0.1:1080');
    expect(socksProxy()).toBeUndefined();
    vi.stubEnv('HTTPS_PROXY', 'proxy.corp:3128');
    expect(socksProxy()).toBeUndefined();
  });

  it('reads a socks5 proxy from HTTPS_PROXY, its credentials decoded and masked in its name', () => {
    vi.stubEnv('HTTPS_PROXY', 'socks5://us%40er:p%3Ass@127.0.0.1:9050');
    expect(socksProxy()).toEqual({
      variable: 'HTTPS_PROXY',
      display: 'socks5://***@127.0.0.1:9050',
      hostname: '127.0.0.1',
      port: 9050,
      username: 'us@er',
      password: 'p:ss',
      remoteDns: false,
    });
  });

  it('reads ALL_PROXY where HTTPS_PROXY is unset or empty, and a socks5h proxy resolves names', () => {
    vi.stubEnv('HTTPS_PROXY', '');
    vi.stubEnv('all_proxy', 'SOCKS5H://[::1]');
    vi.stubEnv('ALL_PROXY', 'socks5://ignored:1');
    expect(socksProxy()).toEqual({
      variable: 'all_proxy',
      display: 'socks5h://[::1]',
      hostname: '::1',
      port: 1080,
      remoteDns: true,
    });
  });

  it('reads the lower-case variable before the upper-case one, as undici does', () => {
    vi.stubEnv('https_proxy', 'socks5://127.0.0.1:1');
    vi.stubEnv('HTTPS_PROXY', 'socks5://127.0.0.1:2');
    expect(socksProxy()).toMatchObject({ variable: 'https_proxy', port: 1 });
  });

  it.each([
    ['socks4://user:secret@127.0.0.1:1080', 'The proxy in ALL_PROXY ("socks4://…") is not supported'],
    ['socks://user:secret@127.0.0.1:1080', 'The proxy in ALL_PROXY ("socks://…") is not supported'],
    ['socks5://user:secret@[bad', 'The SOCKS proxy in ALL_PROXY is not a valid proxy URL'],
    ['socks5://:secret@127.0.0.1', 'The SOCKS proxy in ALL_PROXY is not a valid proxy URL'],
    ['socks5://user:%E0%A4%A@127.0.0.1', 'The SOCKS proxy in ALL_PROXY is not a valid proxy URL'],
    [`socks5://${'u'.repeat(256)}:secret@127.0.0.1`, 'The SOCKS proxy in ALL_PROXY is not a valid proxy URL'],
  ])('fails closed on %s, quoting no credential', (url, message) => {
    vi.stubEnv('ALL_PROXY', url);
    const failure = (() => {
      try {
        socksProxy();
      } catch (error) {
        return error as Error;
      }
      return undefined;
    })();
    expect(failure?.message).toContain(message);
    expect(failure?.message).not.toContain('secret');
  });

  it.each([
    ['NODE_USE_ENV_PROXY', '1', 'ALL_PROXY'],
    ['NODE_OPTIONS', '--use-env-proxy', 'HTTP_PROXY'],
  ])('fails closed on a SOCKS proxy beside %s=%s, which Node would not take', (flag, value, variable) => {
    vi.stubEnv(flag, value);
    vi.stubEnv(variable, 'socks5://user:secret@127.0.0.1:1080');
    expect(() => socksProxy()).toThrow(
      `${variable} names a SOCKS proxy, which NODE_USE_ENV_PROXY=1 and --use-env-proxy do not take: set neither`,
    );
  });

  it('leaves an HTTP proxy beside NODE_USE_ENV_PROXY to Node, whatever ALL_PROXY, which Node never reads, says', () => {
    vi.stubEnv('NODE_USE_ENV_PROXY', '1');
    vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:3128');
    vi.stubEnv('ALL_PROXY', 'socks5://127.0.0.1:1080');
    expect(socksProxy()).toBeUndefined();
    vi.stubEnv('HTTPS_PROXY', undefined);
    vi.stubEnv('http_proxy', 'http://127.0.0.1:3128');
    expect(socksProxy()).toBeUndefined();
  });
});

describe('maskProxyUrl', () => {
  it('masks any credential, and keeps the scheme, host and port', () => {
    expect(maskProxyUrl(new URL('socks5://user:pass@nas:1080'))).toBe('socks5://***@nas:1080');
    expect(maskProxyUrl(new URL('http://user@proxy'))).toBe('http://***@proxy');
    expect(maskProxyUrl(new URL('socks5h://[::1]:9050'))).toBe('socks5h://[::1]:9050');
  });
});

describe('bypassesProxy', () => {
  it('sends nothing direct without NO_PROXY, and everything with *', () => {
    expect(bypassesProxy('nas.local', 443)).toBe(false);
    vi.stubEnv('NO_PROXY', '*');
    expect(bypassesProxy('nas.local', 443)).toBe(true);
  });

  it('matches a host, its subdomains and a port as undici does', () => {
    vi.stubEnv('no_proxy', 'Example.com, .lan *.corp 10.0.0.5:8443,[::1]');
    vi.stubEnv('NO_PROXY', 'ignored.invalid');
    expect(bypassesProxy('example.com', 443)).toBe(true);
    expect(bypassesProxy('nas.example.com', 443)).toBe(true);
    expect(bypassesProxy('notexample.com', 443)).toBe(false);
    expect(bypassesProxy('nas.lan', 443)).toBe(true);
    expect(bypassesProxy('nas.corp', 443)).toBe(true);
    expect(bypassesProxy('10.0.0.5', 8443)).toBe(true);
    expect(bypassesProxy('10.0.0.5', 443)).toBe(false);
    expect(bypassesProxy('[::1]', 443)).toBe(true);
    expect(bypassesProxy('ignored.invalid', 443)).toBe(false);
  });

  // An address stands in for a name, whose subdomains a spec cannot resolve.
  it.each([
    ['127.0.0.1', true],
    ['0.0.1', true],
    ['.0.0.1', true],
    ['*.0.0.1', true],
    ['27.0.0.1', false],
  ])('decides NO_PROXY=%s as the EnvHttpProxyAgent of the undici Node bundles does', async (entry, direct) => {
    const connectProxy = await startConnectProxy();
    const tls = await startTlsServer('a');
    const unchecked = { rejectUnauthorized: false };
    const agent = new EnvHttpProxyAgent({ httpsProxy: connectProxy.url, connect: unchecked, requestTls: unchecked });
    try {
      vi.stubEnv('NO_PROXY', entry);
      await (await agent.request({ origin: `https://${tls.host}`, path: '/', method: 'GET' })).body.dump();
      expect(connectProxy.tunnels.length === 0).toBe(direct);
      expect(bypassesProxy('127.0.0.1', Number(tls.host.split(':')[1]))).toBe(direct);
    } finally {
      await agent.destroy();
      await tls.close();
      await connectProxy.close();
    }
  });
});

describe('installSocksProxy', () => {
  let proxy: SocksServer;
  let tls: TlsServer;
  let installed: SocksInstall | undefined;

  beforeEach(async () => {
    proxy = await startSocksProxy({ credentials: { username: 'user', password: 'secret' } });
    tls = await startTlsServer('a');
    vi.stubEnv('ALL_PROXY', `socks5://user:secret@${proxy.address}`);
  });

  afterEach(async () => {
    await installed?.restore();
    installed = undefined;
    await tls.close();
    await proxy.close();
  });

  it('installs nothing without a SOCKS proxy', async () => {
    vi.stubEnv('ALL_PROXY', undefined);
    const before = getGlobalDispatcher();
    expect(await installSocksProxy()).toBeUndefined();
    expect(getGlobalDispatcher()).toBe(before);
  });

  it('sends HTTPS through the proxy and verifies the certificate as usual', async () => {
    installed = await installSocksProxy();
    expect(installed?.proxy.display).toBe(`socks5://***@${proxy.address}`);
    expect(socksProxyOf(getGlobalDispatcher())).toBe(installed?.proxy);
    const failure = await fetch(`https://${tls.host}/`).catch((error: unknown) => error);
    expect(String((failure as Error).cause)).toMatch(/self[- ]signed/);
    expect(proxy.tunnels).toEqual([tls.host]);
  });

  it('sends plain HTTP through the proxy too', async () => {
    const plain: Server = createServer((_request, response) => response.end('plain'));
    await new Promise<void>((resolve) => plain.listen(0, '127.0.0.1', resolve));
    const address = `127.0.0.1:${(plain.address() as AddressInfo).port}`;
    try {
      installed = await installSocksProxy();
      expect(await (await fetch(`http://${address}/`)).text()).toBe('plain');
      expect(proxy.tunnels).toEqual([address]);
    } finally {
      plain.closeAllConnections();
      plain.close();
    }
  });

  it('dials a host NO_PROXY names directly', async () => {
    vi.stubEnv('NO_PROXY', '127.0.0.1');
    installed = await installSocksProxy();
    await fetch(`https://${tls.host}/`).catch(() => undefined);
    expect(proxy.tunnels).toEqual([]);
  });

  it('puts the previous dispatcher back', async () => {
    const before = getGlobalDispatcher();
    installed = await installSocksProxy();
    await installed?.restore();
    installed = undefined;
    expect(getGlobalDispatcher()).toBe(before);
  });

  it('refuses a global dispatcher that is not Node own, rather than bypass it', async () => {
    const before = getGlobalDispatcher();
    const other = new ProxyAgent('http://127.0.0.1:9');
    setGlobalDispatcher(other);
    try {
      await expect(installSocksProxy()).rejects.toThrow(
        `The server cannot go through the SOCKS proxy socks5://***@${proxy.address}: this process's ` +
          'global dispatcher (ProxyAgent) is not Node\'s own, and would be bypassed',
      );
      expect(getGlobalDispatcher()).toBe(other);
    } finally {
      setGlobalDispatcher(before);
      await other.destroy();
    }
  });
});

describe('proxyNotes', () => {
  const systems = [
    { name: 'self', hostnames: ['nas.lan'], allowSelfSigned: true },
    { name: 'pinned', hostnames: ['other.lan'], tlsFingerprint: 'AB' },
  ];
  const socks = {
    variable: 'ALL_PROXY',
    display: 'socks5://***@127.0.0.1:1080',
    hostname: '127.0.0.1',
    port: 1080,
    remoteDns: false,
  };
  const warning = (proxy: string) =>
    `Warning: "self" accepts any TLS certificate ("allowSelfSigned") and is reached through the proxy ` +
    `${proxy}, so whoever runs the proxy can read its API key. Pin its certificate with ` +
    '"tlsFingerprint" instead (re-run "truenas-mcp init")';

  it('without a proxy, notes each system that accepts any certificate', () => {
    expect(proxyNotes(systems, undefined)).toEqual(['Note: "self" accepts any TLS certificate ("allowSelfSigned")']);
  });

  it('names the SOCKS proxy and its variable, and warns of a system that trusts it with its key', () => {
    expect(proxyNotes(systems, socks)).toEqual([
      'Note: connecting through the SOCKS proxy socks5://***@127.0.0.1:1080, from ALL_PROXY',
      warning('socks5://***@127.0.0.1:1080'),
    ]);
  });

  it('only notes a system NO_PROXY sends direct, and says NO_PROXY applies', () => {
    vi.stubEnv('NO_PROXY', '.lan');
    expect(proxyNotes([...systems, { name: 'odd', hostnames: ['a b'], allowSelfSigned: true }], socks)).toEqual([
      'Note: connecting through the SOCKS proxy socks5://***@127.0.0.1:1080, from ALL_PROXY, except to the ' +
        'hosts NO_PROXY names',
      'Note: "self" accepts any TLS certificate ("allowSelfSigned")',
      'Note: "odd" accepts any TLS certificate ("allowSelfSigned")',
    ]);
  });

  it('warns the same of the HTTP proxy NODE_USE_ENV_PROXY sets up, its credentials masked', () => {
    vi.stubEnv('NODE_USE_ENV_PROXY', '1');
    vi.stubEnv('HTTPS_PROXY', 'http://user:secret@proxy.corp:3128');
    expect(proxyNotes(systems, undefined)).toEqual([warning('http://***@proxy.corp:3128')]);
  });
});
