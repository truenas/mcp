import { createServer, type AddressInfo, type Server } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { askPin, readCertificate, type PresentedCertificate } from '@/certificate';
import { startConnectProxy, type ConnectProxy } from '../tests/helpers/connect-proxy';
import { startSocksProxy, type SocksServer } from '../tests/helpers/socks-proxy';
import { fixtureFingerprint, startTlsServer, type TlsServer } from '../tests/helpers/tls-server';

const A = fixtureFingerprint('a');
const B = fixtureFingerprint('b');

describe('readCertificate', () => {
  let server: TlsServer | undefined;
  let silent: Server | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
    silent?.close();
    silent = undefined;
  });

  it('reads a certificate this machine does not trust', async () => {
    server = await startTlsServer('a');
    await expect(readCertificate(server.host)).resolves.toMatchObject({
      fingerprint: A,
      subject: 'truenas.local',
      issuer: 'truenas.local',
      trusted: false,
    });
  });

  it('fails on a host that refuses the connection', async () => {
    server = await startTlsServer('a');
    const { host } = server;
    await server.close();
    server = undefined;
    await expect(readCertificate(host)).rejects.toThrow(/ECONNREFUSED/);
  });

  it('gives up on a host that never answers the handshake', async () => {
    const listener = createServer(() => undefined);
    silent = listener;
    await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
    const { port } = listener.address() as AddressInfo;
    await expect(readCertificate(`127.0.0.1:${port}`, 50)).rejects.toThrow(
      'no TLS answer within 0.05s',
    );
  });

  describe('behind the proxy NODE_USE_ENV_PROXY sets up', () => {
    let proxy: ConnectProxy;

    beforeEach(async () => {
      proxy = await startConnectProxy();
      vi.stubEnv('https_proxy', proxy.url);
      for (const name of ['HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY', 'no_proxy', 'NO_PROXY']) {
        vi.stubEnv(name, undefined);
      }
      vi.stubEnv('NODE_USE_ENV_PROXY', '1');
    });

    afterEach(async () => {
      vi.unstubAllEnvs();
      await proxy.close();
    });

    it('reads the certificate inside a CONNECT tunnel, as the server would reach the host', async () => {
      server = await startTlsServer('a');
      await expect(readCertificate(server.host)).resolves.toMatchObject({ fingerprint: A, trusted: false });
      expect(proxy.tunnels).toEqual([server.host]);
    });

    it('dials a host NO_PROXY names directly', async () => {
      server = await startTlsServer('b');
      vi.stubEnv('NO_PROXY', '127.0.0.1');
      await expect(readCertificate(server.host)).resolves.toMatchObject({ fingerprint: B });
      expect(proxy.tunnels).toEqual([]);
    });

    it('fails when the proxy refuses the connection', async () => {
      server = await startTlsServer('a');
      await proxy.close();
      await expect(readCertificate(server.host)).rejects.toThrow(/ECONNREFUSED/);
    });

    it('gives up on a host that never answers the handshake', async () => {
      const listener = createServer(() => undefined);
      silent = listener;
      await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
      const { port } = listener.address() as AddressInfo;
      await expect(readCertificate(`127.0.0.1:${port}`, 200)).rejects.toThrow('no TLS answer within 0.2s');
    });

    it('refuses a SOCKS proxy, which Node would not take', async () => {
      vi.stubEnv('https_proxy', 'socks5://127.0.0.1:1080');
      await expect(readCertificate('nas.local')).rejects.toThrow(
        'https_proxy names a SOCKS proxy, which NODE_USE_ENV_PROXY=1 and --use-env-proxy do not take',
      );
    });

    it('refuses a proxy that is not a URL', async () => {
      vi.stubEnv('https_proxy', 'not a url');
      await expect(readCertificate('nas.local')).rejects.toThrow(
        'The certificate checks cannot go through the proxy set in HTTPS_PROXY or HTTP_PROXY',
      );
    });
  });

  describe('behind a SOCKS proxy in the environment', () => {
    let proxy: SocksServer;

    beforeEach(async () => {
      proxy = await startSocksProxy();
      for (const name of ['https_proxy', 'HTTPS_PROXY', 'all_proxy', 'no_proxy', 'NO_PROXY', 'NODE_USE_ENV_PROXY']) {
        vi.stubEnv(name, undefined);
      }
      vi.stubEnv('NODE_OPTIONS', '');
      vi.stubEnv('ALL_PROXY', `socks5h://${proxy.address}`);
    });

    afterEach(async () => {
      vi.unstubAllEnvs();
      await proxy.close();
    });

    it('reads the certificate inside the tunnel, as the server would reach the host', async () => {
      server = await startTlsServer('a');
      await expect(readCertificate(server.host)).resolves.toMatchObject({ fingerprint: A, trusted: false });
      expect(proxy.tunnels).toEqual([server.host]);
    });

    it('dials a host NO_PROXY names directly', async () => {
      server = await startTlsServer('b');
      vi.stubEnv('NO_PROXY', '127.0.0.1');
      await expect(readCertificate(server.host)).resolves.toMatchObject({ fingerprint: B });
      expect(proxy.tunnels).toEqual([]);
    });

    it('fails when the proxy cannot reach the host', async () => {
      server = await startTlsServer('a');
      const { host } = server;
      await server.close();
      server = undefined;
      await expect(readCertificate(host)).rejects.toThrow('the host refused the connection');
    });

    it('fails closed on a SOCKS proxy that is not SOCKS5', async () => {
      vi.stubEnv('ALL_PROXY', 'socks4://127.0.0.1:1080');
      await expect(readCertificate('nas.local')).rejects.toThrow('The proxy in ALL_PROXY ("socks4://…") is not supported');
    });
  });
});

describe('askPin', () => {
  const cert = (fingerprint: string, trusted = false): PresentedCertificate => ({
    fingerprint,
    subject: 'truenas.local',
    issuer: 'truenas.local',
    validTo: 'Nov  7 00:00:00 2126 GMT',
    trusted,
  });

  function io(answer: boolean) {
    let transcript = '';
    const confirm = vi.fn(() => Promise.resolve(answer));
    return {
      confirm,
      write: (text: string) => {
        transcript += text;
      },
      transcript: () => transcript,
    };
  }

  it('pins the certificate when the user accepts it, showing its fingerprint', async () => {
    const steps = io(true);
    const answer = await askPin('nas', ['nas.local'], steps, () => Promise.resolve(cert(A)));
    expect(answer).toEqual({ kind: 'pinned', fingerprint: A });
    expect(steps.transcript()).toContain(`SHA-256  ${A}`);
    expect(steps.transcript()).toContain('nas.local presents a TLS certificate this machine');
    expect(steps.confirm).toHaveBeenCalledWith('  Pin this certificate for "nas"?', true);
  });

  it('pins nothing when the user declines', async () => {
    const answer = await askPin('nas', ['nas.local'], io(false), () => Promise.resolve(cert(A)));
    expect(answer).toEqual({ kind: 'unverified' });
  });

  it('needs no pin where every host presents a trusted certificate', async () => {
    const steps = io(true);
    const read = () => Promise.resolve(cert(A, true));
    expect(await askPin('nas', ['a', 'b'], steps, read)).toEqual({ kind: 'trusted' });
    expect(steps.confirm).not.toHaveBeenCalled();
  });

  it('offers one pin for every host when they all present one certificate', async () => {
    const steps = io(true);
    const read = (host: string) => Promise.resolve(cert(A, host === 'a'));
    expect(await askPin('nas', ['a', 'b'], steps, read)).toEqual({ kind: 'pinned', fingerprint: A });
    expect(steps.transcript()).toContain('a, b present a TLS certificate');
  });

  it('pins nothing when the hosts present different certificates', async () => {
    const steps = io(true);
    const read = (host: string) => Promise.resolve(cert(host === 'a' ? A : B));
    expect(await askPin('nas', ['a', 'b'], steps, read)).toEqual({ kind: 'unverified' });
    expect(steps.transcript()).toContain('present different TLS certificates');
    expect(steps.confirm).not.toHaveBeenCalled();
  });

  it('pins nothing when a certificate cannot be read, and says why', async () => {
    const steps = io(true);
    const answer = await askPin('nas', ['nas.local'], steps, () =>
      Promise.reject(new Error('getaddrinfo ENOTFOUND nas.local')),
    );
    expect(answer).toEqual({ kind: 'unverified' });
    expect(steps.transcript()).toContain(
      'Could not read the TLS certificate of nas.local: getaddrinfo ENOTFOUND nas.local',
    );
  });
});
