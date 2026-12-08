import type { TrueNasApiClient } from '@truenas/api-client';
import type { ClientFactory, SystemSpec } from '@truenas/mcp-base';
import {
  Agent,
  EnvHttpProxyAgent,
  getGlobalDispatcher,
  ProxyAgent,
  setGlobalDispatcher,
  type Dispatcher,
} from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CertificateChangedError,
  hostKey,
  installPins,
  normalizeFingerprint,
  pinsByHost,
  type PinGuard,
} from '@/pinning';
import { installSocksProxy, type SocksInstall } from '@/proxy';
import { startConnectProxy, type ConnectProxy } from '../tests/helpers/connect-proxy';
import { startSocksProxy, type SocksServer } from '../tests/helpers/socks-proxy';
import {
  fixtureFingerprint,
  openWebSocket,
  startTlsServer,
  type TlsServer,
} from '../tests/helpers/tls-server';

const A = fixtureFingerprint('a');
const B = fixtureFingerprint('b');

describe('normalizeFingerprint', () => {
  it('accepts any case, with or without colons, and prints it as Node does', () => {
    expect(normalizeFingerprint(A.toLowerCase())).toBe(A);
    expect(normalizeFingerprint(` ${A.replace(/:/g, '')} `)).toBe(A);
  });

  it('refuses anything but 32 bytes of hex', () => {
    expect(normalizeFingerprint(A.slice(3))).toBeUndefined();
    expect(normalizeFingerprint(`${A}:00`)).toBeUndefined();
    expect(normalizeFingerprint(A.replace(/^../, 'ZZ'))).toBeUndefined();
  });
});

describe('hostKey', () => {
  it('adds the default port and takes the brackets off an IPv6 address', () => {
    expect(hostKey('NAS.local')).toBe('nas.local:443');
    expect(hostKey('10.0.0.5:8443')).toBe('10.0.0.5:8443');
    expect(hostKey('[::1]:8443')).toBe('::1:8443');
  });
});

describe('pinsByHost', () => {
  const system = (name: string, hostnames: string[], tlsFingerprint?: string) => ({
    name,
    hostnames,
    ...(tlsFingerprint !== undefined ? { tlsFingerprint } : {}),
  });

  it('pins every host of a pinned system, and nothing for an unpinned one', () => {
    const pins = pinsByHost([system('a', ['a.local', 'a2.local:8443'], A), system('b', ['b.local'])]);
    expect([...pins.keys()]).toEqual(['a.local:443', 'a2.local:8443']);
    expect(pins.get('a2.local:8443')).toEqual({ system: 'a', fingerprint: A });
  });

  it('lets two systems pin one host to the same certificate, and refuses two', () => {
    expect(pinsByHost([system('a', ['nas'], A), system('b', ['nas:443'], A)]).size).toBe(1);
    expect(() => pinsByHost([system('a', ['nas'], A), system('b', ['nas:443'], B)])).toThrow(
      '"a" and "b" pin different certificates for nas:443',
    );
  });

  it('accepts any certificate for a system that allows self-signed ones, pinned or not', () => {
    const pins = pinsByHost([
      { ...system('a', ['a.local'], A), allowSelfSigned: true },
      { ...system('b', ['b.local']), allowSelfSigned: true },
      { ...system('c', ['c.local']), allowSelfSigned: false },
    ]);
    expect(Object.fromEntries(pins)).toEqual({
      'a.local:443': { system: 'a' },
      'b.local:443': { system: 'b' },
    });
  });

  it('refuses one host pinned by one system and allowed any certificate by another', () => {
    expect(() =>
      pinsByHost([system('a', ['nas'], A), { ...system('b', ['nas']), allowSelfSigned: true }]),
    ).toThrow('"a" and "b" check the certificate of nas:443 differently');
  });

  it('refuses one host allowed any certificate by one system and verified by another', () => {
    expect(() =>
      pinsByHost([{ ...system('a', ['nas']), allowSelfSigned: true }, system('b', ['nas:443', 'not a host'])]),
    ).toThrow('"a" sets "allowSelfSigned" for nas:443, which "b" reaches with its certificate verified');
    expect(pinsByHost([system('a', ['nas'], A), system('b', ['nas'])]).size).toBe(1);
  });
});

describe('installPins', () => {
  let server: TlsServer;
  let guard: PinGuard | undefined;

  beforeEach(async () => {
    server = await startTlsServer('a');
  });

  afterEach(async () => {
    await guard?.restore();
    guard = undefined;
    await server.close();
  });

  const pinned = (fingerprint: string) => [
    { name: 'nas', hostnames: [server.host], tlsFingerprint: fingerprint },
  ];

  it('changes nothing when no system is pinned, so a self-signed certificate is refused', async () => {
    const before = getGlobalDispatcher();
    guard = await installPins([{ name: 'nas', hostnames: [server.host], allowSelfSigned: false }]);
    expect(getGlobalDispatcher()).toBe(before);
    const factory: ClientFactory = vi.fn();
    expect(guard.wrap(factory)).toBe(factory);
    const failure = await fetch(`https://${server.host}/`).catch((error: unknown) => error);
    expect(String((failure as Error).cause)).toMatch(/self[- ]signed/);
  });

  it('accepts any certificate from a system that allows self-signed ones, and only from it', async () => {
    const other = await startTlsServer('b');
    try {
      guard = await installPins([
        { name: 'nas', hostnames: [server.host], allowSelfSigned: true },
        { name: 'verified', hostnames: [other.host] },
      ]);
      expect(await (await fetch(`https://${server.host}/`)).text()).toBe('ok');
      expect(await openWebSocket(`wss://${server.host}/websocket`)).toBe('open');
      server.present('b');
      expect((await fetch(`https://${server.host}/`)).status).toBe(200);
      const failure = await fetch(`https://${other.host}/`).catch((error: unknown) => error);
      expect(String((failure as Error).cause)).toMatch(/self[- ]signed/);
    } finally {
      await other.close();
    }
  });

  it('accepts the pinned certificate over fetch and WebSocket, whoever issued it', async () => {
    guard = await installPins(pinned(A));
    const response = await fetch(`https://${server.host}/`);
    expect(await response.text()).toBe('ok');
    expect(await openWebSocket(`wss://${server.host}/websocket`)).toBe('open');
  });

  it('refuses any other certificate over fetch and WebSocket, and says so', async () => {
    const onRefused = vi.fn();
    guard = await installPins(pinned(B), onRefused);
    const failure = await fetch(`https://${server.host}/`).catch((error: unknown) => error);
    const cause = (failure as Error).cause;
    expect(cause).toBeInstanceOf(CertificateChangedError);
    expect((cause as Error).message).toBe(
      `The TLS certificate of "nas" at ${server.host} has changed: it presents SHA-256 ${A}, ` +
        `but the config pins ${B}. The connection was refused in case something is ` +
        'intercepting it. If the certificate was renewed or replaced on purpose, re-pin it: ' +
        're-run "truenas-mcp init", or set this system\'s "tlsFingerprint" to the new fingerprint',
    );
    expect(await openWebSocket(`wss://${server.host}/websocket`)).toBe('error');
    expect(onRefused).toHaveBeenCalledTimes(2);
  });

  it('passes a pinned host failure to connect through as it is', async () => {
    const onRefused = vi.fn();
    guard = await installPins(pinned(A), onRefused);
    await server.close();
    const failure = await fetch(`https://${server.host}/`).catch((error: unknown) => error);
    expect(String((failure as Error).cause)).toMatch(/ECONNREFUSED/);
    expect(onRefused).not.toHaveBeenCalled();
  });

  it('refuses a renewed certificate until it is pinned again', async () => {
    guard = await installPins(pinned(A));
    server.present('b');
    await expect(fetch(`https://${server.host}/`)).rejects.toThrow('fetch failed');
    await guard.restore();
    guard = await installPins(pinned(B));
    expect((await fetch(`https://${server.host}/`)).status).toBe(200);
  });

  it('leaves an unpinned host to normal checking, which refuses a self-signed certificate', async () => {
    guard = await installPins([{ name: 'other', hostnames: ['elsewhere.invalid'], tlsFingerprint: A }]);
    const failure = await fetch(`https://${server.host}/`).catch((error: unknown) => error);
    expect(String((failure as Error).cause)).toMatch(/self[- ]signed/);
  });

  it('sends every unpinned request on to the dispatcher that was there, a proxy say', async () => {
    const before = getGlobalDispatcher();
    const seen: string[] = [];
    const inner = new Agent();
    const proxy: Dispatcher = Object.assign(Object.create(inner) as Dispatcher, {
      dispatch: (options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler) => {
        seen.push(String(options.origin));
        return inner.dispatch(options, handler);
      },
    });
    setGlobalDispatcher(proxy);
    try {
      guard = await installPins(pinned(A));
      await fetch(`https://${server.host}/`);
      await fetch(`http://${server.host}/`).catch(() => undefined);
      await fetch(`https://localhost:${server.host.split(':')[1]}/`).catch(() => undefined);
      expect(seen).toEqual([
        `http://${server.host}`,
        `https://localhost:${server.host.split(':')[1]}`,
      ]);
    } finally {
      await guard?.restore();
      guard = undefined;
      setGlobalDispatcher(before);
      await inner.destroy();
    }
  });

  describe('behind the proxy NODE_USE_ENV_PROXY sets up', () => {
    let proxy: ConnectProxy;
    let before: Dispatcher;
    let environment: EnvHttpProxyAgent;

    beforeEach(async () => {
      proxy = await startConnectProxy();
      for (const name of ['https_proxy', 'HTTPS_PROXY']) {
        vi.stubEnv(name, proxy.url);
      }
      for (const name of ['http_proxy', 'HTTP_PROXY', 'no_proxy', 'NO_PROXY']) {
        vi.stubEnv(name, '');
      }
      vi.stubEnv('NODE_USE_ENV_PROXY', '1');
      before = getGlobalDispatcher();
      environment = new EnvHttpProxyAgent();
      setGlobalDispatcher(environment);
    });

    afterEach(async () => {
      await guard?.restore();
      guard = undefined;
      setGlobalDispatcher(before);
      vi.unstubAllEnvs();
      await environment.destroy();
      await proxy.close();
    });

    it('tunnels to a pinned system through the proxy and accepts its certificate', async () => {
      guard = await installPins(pinned(A));
      expect(await (await fetch(`https://${server.host}/`)).text()).toBe('ok');
      expect(await openWebSocket(`wss://${server.host}/websocket`)).toBe('open');
      expect(proxy.tunnels).toEqual([server.host, server.host]);
    });

    it('refuses a different certificate inside the tunnel, and says so', async () => {
      const onRefused = vi.fn();
      guard = await installPins(pinned(B), onRefused);
      const failure = await fetch(`https://${server.host}/`).catch((error: unknown) => error);
      expect((failure as Error).cause).toBeInstanceOf(CertificateChangedError);
      expect(proxy.tunnels).toEqual([server.host]);
      expect(onRefused).toHaveBeenCalledOnce();
    });

    it('tunnels to a system that allows self-signed certificates, and verifies the rest', async () => {
      const other = await startTlsServer('b');
      try {
        guard = await installPins([
          { name: 'nas', hostnames: [server.host], allowSelfSigned: true },
          { name: 'verified', hostnames: [other.host] },
        ]);
        expect((await fetch(`https://${server.host}/`)).status).toBe(200);
        const failure = await fetch(`https://${other.host}/`).catch((error: unknown) => error);
        expect(String((failure as Error).cause)).toMatch(/self[- ]signed/);
        expect(proxy.tunnels).toEqual([server.host, other.host]);
      } finally {
        await other.close();
      }
    });

    it('tunnels through the proxy from checks installed over other checks, as new_nas does', async () => {
      const other = await startTlsServer('b');
      const outer = await installPins([{ name: 'other', hostnames: [other.host], allowSelfSigned: true }]);
      try {
        guard = await installPins(pinned(A));
        expect(await (await fetch(`https://${server.host}/`)).text()).toBe('ok');
        expect((await fetch(`https://${other.host}/`)).status).toBe(200);
        expect(proxy.tunnels).toEqual([server.host, other.host]);
      } finally {
        await guard?.restore();
        guard = undefined;
        await outer.restore();
        await other.close();
      }
    });

    it('follows the proxy Node sets up for --use-env-proxy too', async () => {
      vi.stubEnv('NODE_USE_ENV_PROXY', '');
      vi.stubEnv('NODE_OPTIONS', '--max-old-space-size=512 --use-env-proxy');
      guard = await installPins(pinned(A));
      expect(await (await fetch(`https://${server.host}/`)).text()).toBe('ok');
      expect(proxy.tunnels).toEqual([server.host]);
    });

    it('refuses a proxy Node was not told to build from the environment, rather than bypass it', async () => {
      vi.stubEnv('NODE_USE_ENV_PROXY', '');
      vi.stubEnv('NODE_OPTIONS', '');
      await expect(installPins(pinned(A))).rejects.toThrow(
        "The certificate checks cannot follow this process's global dispatcher (EnvHttpProxyAgent): " +
          'they dial directly, through the SOCKS proxy the server sets up from the environment, or ' +
          'through the proxy Node sets up with NODE_USE_ENV_PROXY=1 or --use-env-proxy, and through no other',
      );
      expect(getGlobalDispatcher()).toBe(environment);
    });

    // The path a SOCKS proxy took past the pins before the server set up its own: undici's
    // Socks5ProxyAgent, under an EnvHttpProxyAgent an embedder built, never calls the checking connector.
    it('refuses an EnvHttpProxyAgent of the process own over a SOCKS proxy, rather than bypass it', async () => {
      vi.stubEnv('NODE_USE_ENV_PROXY', '');
      vi.stubEnv('NODE_OPTIONS', '');
      vi.stubEnv('https_proxy', 'socks5://127.0.0.1:1080');
      await expect(installPins(pinned(B))).rejects.toThrow(
        "The certificate checks cannot follow this process's global dispatcher (EnvHttpProxyAgent)",
      );
      expect(getGlobalDispatcher()).toBe(environment);
    });

    // Node takes no SOCKS proxy for NODE_USE_ENV_PROXY; were it to, its tunnel would pass the checks by.
    it.each([
      ['HTTPS_PROXY', 'socks5://127.0.0.1:1080', '"socks5://…"'],
      ['https_proxy', 'socks://user:secret@127.0.0.1:1080', '"socks://…"'],
      ['HTTP_PROXY', 'socks5h://127.0.0.1:1080', '"socks5h://…"'],
      ['HTTPS_PROXY', 'not a url', 'set'],
    ])('refuses a pin through %s=%s, which is not an HTTP(S) proxy', async (name, url, named) => {
      for (const variable of ['https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY']) {
        vi.stubEnv(variable, undefined);
      }
      vi.stubEnv(name, url);
      const failure = await installPins(pinned(B)).catch((error: unknown) => error);
      expect((failure as Error).message).toBe(
        `The certificate checks cannot go through the proxy ${named} in HTTPS_PROXY or HTTP_PROXY: ` +
          'with NODE_USE_ENV_PROXY=1 or --use-env-proxy they tunnel only through an http:// or https:// ' +
          'proxy. For a SOCKS proxy, set neither, and the server reads it from HTTPS_PROXY or ALL_PROXY itself',
      );
      expect((failure as Error).message).not.toContain('secret');
      expect(getGlobalDispatcher()).toBe(environment);
    });
  });

  describe('behind the SOCKS proxy the server sets up from the environment', () => {
    let proxy: SocksServer;
    let socks: SocksInstall | undefined;

    beforeEach(async () => {
      proxy = await startSocksProxy({ credentials: { username: 'user', password: 'secret' } });
      for (const name of ['https_proxy', 'HTTPS_PROXY', 'all_proxy', 'no_proxy', 'NO_PROXY', 'NODE_USE_ENV_PROXY']) {
        vi.stubEnv(name, undefined);
      }
      vi.stubEnv('NODE_OPTIONS', '');
      vi.stubEnv('ALL_PROXY', `socks5h://user:secret@${proxy.address}`);
      socks = await installSocksProxy();
    });

    afterEach(async () => {
      await guard?.restore();
      guard = undefined;
      await socks?.restore();
      vi.unstubAllEnvs();
      await proxy.close();
    });

    it('tunnels to a pinned system and accepts its certificate over fetch and WebSocket', async () => {
      guard = await installPins(pinned(A));
      expect(await (await fetch(`https://${server.host}/`)).text()).toBe('ok');
      expect(await openWebSocket(`wss://${server.host}/websocket`)).toBe('open');
      expect(proxy.tunnels).toEqual([server.host, server.host]);
    });

    it('refuses a different certificate inside the tunnel, and says so', async () => {
      const onRefused = vi.fn();
      guard = await installPins(pinned(B), onRefused);
      const failure = await fetch(`https://${server.host}/`).catch((error: unknown) => error);
      expect((failure as Error).cause).toBeInstanceOf(CertificateChangedError);
      expect(proxy.tunnels).toEqual([server.host]);
      expect(onRefused).toHaveBeenCalledOnce();
    });

    it('tunnels to a system that allows self-signed certificates, and verifies the rest', async () => {
      const other = await startTlsServer('b');
      try {
        guard = await installPins([
          { name: 'nas', hostnames: [server.host], allowSelfSigned: true },
          { name: 'verified', hostnames: [other.host] },
        ]);
        server.present('b');
        expect((await fetch(`https://${server.host}/`)).status).toBe(200);
        const failure = await fetch(`https://${other.host}/`).catch((error: unknown) => error);
        expect(String((failure as Error).cause)).toMatch(/self[- ]signed/);
        expect(proxy.tunnels).toEqual([server.host, other.host]);
      } finally {
        await other.close();
      }
    });

    it('tunnels from checks installed over other checks, as new_nas does', async () => {
      const other = await startTlsServer('b');
      const outer = await installPins([{ name: 'other', hostnames: [other.host], allowSelfSigned: true }]);
      try {
        guard = await installPins(pinned(A));
        expect(await (await fetch(`https://${server.host}/`)).text()).toBe('ok');
        expect((await fetch(`https://${other.host}/`)).status).toBe(200);
        expect(proxy.tunnels).toEqual([server.host, other.host]);
      } finally {
        await guard?.restore();
        guard = undefined;
        await outer.restore();
        await other.close();
      }
    });

    it('dials a pinned host NO_PROXY names directly, still checked', async () => {
      vi.stubEnv('NO_PROXY', '127.0.0.1');
      guard = await installPins(pinned(B));
      const failure = await fetch(`https://${server.host}/`).catch((error: unknown) => error);
      expect((failure as Error).cause).toBeInstanceOf(CertificateChangedError);
      expect(proxy.tunnels).toEqual([]);
    });
  });

  it('refuses any other dispatcher, such as a ProxyAgent, rather than bypass it', async () => {
    const before = getGlobalDispatcher();
    const other = new ProxyAgent('http://127.0.0.1:9');
    setGlobalDispatcher(other);
    try {
      await expect(installPins(pinned(A))).rejects.toThrow(
        "The certificate checks cannot follow this process's global dispatcher (ProxyAgent)",
      );
      expect(getGlobalDispatcher()).toBe(other);
    } finally {
      setGlobalDispatcher(before);
      await other.destroy();
    }
  });

  it('puts the previous dispatcher back', async () => {
    const before = getGlobalDispatcher();
    guard = await installPins(pinned(A));
    expect(getGlobalDispatcher()).not.toBe(before);
    await guard.restore();
    guard = undefined;
    expect(getGlobalDispatcher()).toBe(before);
  });

  describe('wrap', () => {
    const spec = (hostnames: string[]): SystemSpec => ({
      name: 'nas',
      hostnames,
      username: 'u',
      apiKey: 'k',
    });

    it('fails a connect a pin refused with the pin message, not the client one', async () => {
      guard = await installPins(pinned(B));
      const factory: ClientFactory = async () => {
        await fetch(`https://${server.host}/`).catch(() => undefined);
        throw new TypeError('Cannot reach host');
      };
      await expect(guard.wrap(factory)(spec([server.host]))).rejects.toBeInstanceOf(
        CertificateChangedError,
      );
    });

    it('passes any other outcome through', async () => {
      guard = await installPins(pinned(A));
      const client = {} as TrueNasApiClient;
      await expect(guard.wrap(() => Promise.resolve(client))(spec([server.host]))).resolves.toBe(
        client,
      );
      const failing = guard.wrap(() => Promise.reject(new Error('Authentication failed')));
      await expect(failing(spec(['a b', server.host]))).rejects.toThrow('Authentication failed');
    });

    it('forgets a refusal from an earlier attempt', async () => {
      guard = await installPins(pinned(B));
      await fetch(`https://${server.host}/`).catch(() => undefined);
      const failing = guard.wrap(() => Promise.reject(new Error('Authentication failed')));
      await expect(failing(spec([server.host]))).rejects.toThrow('Authentication failed');
    });
  });
});
