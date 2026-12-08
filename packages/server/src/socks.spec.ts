import { readFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import type { TLSSocket } from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { openTunnel, SocksError, tunnelConnector, type SocksProxy } from '@/socks';
import { startScriptedProxy, startSocksProxy, type SocksServer } from '../tests/helpers/socks-proxy';
import { fixtureFingerprint, startTlsServer, type TlsServer } from '../tests/helpers/tls-server';

const DISPLAY = 'socks5://***@proxy';

function proxyAt(server: SocksServer, extra: Partial<SocksProxy> = {}): SocksProxy {
  const [hostname = '', port = ''] = server.address.split(':');
  return { display: DISPLAY, hostname, port: Number(port), remoteDns: false, ...extra };
}

/** Connects through `connector` and resolves with the socket, or rejects with its error. */
function connectThrough(
  connector: ReturnType<typeof tunnelConnector>,
  hostname: string,
  port: number,
  protocol = 'https:',
): Promise<Socket> {
  return new Promise((resolve, reject) => {
    connector({ hostname, host: `${hostname}:${port}`, port: String(port), protocol }, (error, socket) => {
      if (error !== null) {
        reject(error);
      } else {
        resolve(socket as Socket);
      }
    });
  });
}

describe('openTunnel and tunnelConnector through a working proxy', () => {
  let tls: TlsServer;
  let proxy: SocksServer | undefined;

  afterEach(async () => {
    await proxy?.close();
    proxy = undefined;
    await tls.close();
  });

  const tlsPort = (): number => Number(tls.host.split(':')[1]);

  it('runs TLS to the system inside the tunnel, so the system presents its own certificate', async () => {
    tls = await startTlsServer('a');
    proxy = await startSocksProxy();
    const socket = await connectThrough(tunnelConnector(proxyAt(proxy), { rejectUnauthorized: false }, 5000), '127.0.0.1', tlsPort());
    expect((socket as TLSSocket).getPeerCertificate().fingerprint256).toBe(fixtureFingerprint('a'));
    socket.destroy();
    expect(proxy.tunnels).toEqual([tls.host]);
  });

  it('verifies the certificate inside the tunnel as usual, refusing one nothing trusts', async () => {
    tls = await startTlsServer('a');
    proxy = await startSocksProxy();
    await expect(connectThrough(tunnelConnector(proxyAt(proxy), {}, 5000), '127.0.0.1', tlsPort())).rejects.toThrow(
      /self[- ]signed/,
    );
  });

  it('with socks5h, sends the name for the proxy to resolve, and accepts a certificate a trusted CA vouches for', async () => {
    tls = await startTlsServer('a');
    proxy = await startSocksProxy({ hosts: { 'truenas.local': '127.0.0.1' } });
    const ca = readFileSync(new URL('../tests/fixtures/tls/a.crt', import.meta.url));
    const connector = tunnelConnector(proxyAt(proxy, { remoteDns: true }), { ca }, 5000);
    const socket = await connectThrough(connector, 'truenas.local', tlsPort());
    expect((socket as TLSSocket).authorized).toBe(true);
    socket.destroy();
    expect(proxy.tunnels).toEqual([`truenas.local:${tlsPort()}`]);
  });

  /** A proxy that records the address type and bytes of each CONNECT, then hangs up. */
  const recording = (seen: string[]) =>
    startScriptedProxy(async (socket, read) => {
      await read(3);
      socket.write(Buffer.from([5, 0]));
      const [, , , type = 0] = await read(4);
      const length = type === 1 ? 4 : type === 4 ? 16 : ((await read(1))[0] ?? 0);
      seen.push(`${type}:${(await read(length + 2)).subarray(0, length).toString('hex')}`);
      socket.destroy();
    });

  it('with socks5, resolves the name here and sends the address', async () => {
    tls = await startTlsServer('a');
    const seen: string[] = [];
    proxy = await recording(seen);
    await openTunnel(proxyAt(proxy), 'localhost', 443, 5000).catch(() => undefined);
    expect(seen).toHaveLength(1);
    expect(['1:7f000001', `4:${'0'.repeat(31)}1`]).toContain(seen[0]);
  });

  it('sends an IPv6 address as one, an IPv4-mapped one included', async () => {
    tls = await startTlsServer('a');
    const seen: string[] = [];
    proxy = await recording(seen);
    for (const address of ['2001:db8::1', '::ffff:192.0.2.1', 'fe80::']) {
      await openTunnel(proxyAt(proxy), address, 443, 5000).catch(() => undefined);
    }
    expect(seen).toEqual([
      '4:20010db8000000000000000000000001',
      '4:00000000000000000000ffffc0000201',
      '4:fe800000000000000000000000000000',
    ]);
  });

  it('passes a plain HTTP connection through without TLS', async () => {
    tls = await startTlsServer('a');
    proxy = await startSocksProxy();
    const socket = await connectThrough(tunnelConnector(proxyAt(proxy), {}, 5000), '127.0.0.1', tlsPort(), 'http:');
    expect('encrypted' in socket).toBe(false);
    socket.destroy();
  });

  it('authenticates with the username and password', async () => {
    tls = await startTlsServer('a');
    proxy = await startSocksProxy({ credentials: { username: 'user', password: 'secret' } });
    const socket = await openTunnel(proxyAt(proxy, { username: 'user', password: 'secret' }), '127.0.0.1', tlsPort(), 5000);
    socket.destroy();
    await expect(
      openTunnel(proxyAt(proxy, { username: 'user', password: 'wrong' }), '127.0.0.1', tlsPort(), 5000),
    ).rejects.toThrow(`The SOCKS proxy ${DISPLAY} refused the username and password`);
  });

  it('says when the proxy needs credentials it was not given', async () => {
    tls = await startTlsServer('a');
    proxy = await startSocksProxy({ credentials: { username: 'user', password: 'secret' } });
    await expect(openTunnel(proxyAt(proxy), '127.0.0.1', tlsPort(), 5000)).rejects.toThrow(
      `The SOCKS proxy ${DISPLAY} accepts none of the authentication methods offered ` +
        '(none; put a username and password in its URL)',
    );
  });

  it('says why the proxy could not connect to the system', async () => {
    tls = await startTlsServer('a');
    proxy = await startSocksProxy();
    await tls.close();
    await expect(openTunnel(proxyAt(proxy), '127.0.0.1', tlsPort(), 5000)).rejects.toThrow(
      `The SOCKS proxy ${DISPLAY} could not connect to 127.0.0.1:${tlsPort()}: the host refused the connection`,
    );
  });

  it('says when the proxy cannot be reached', async () => {
    tls = await startTlsServer('a');
    proxy = await startSocksProxy();
    const unreachable = proxyAt(proxy);
    await proxy.close();
    proxy = undefined;
    await expect(openTunnel(unreachable, '127.0.0.1', tlsPort(), 5000)).rejects.toThrow(
      `Could not reach the SOCKS proxy ${DISPLAY}: connect ECONNREFUSED`,
    );
  });
});

describe('openTunnel against a misbehaving proxy', () => {
  let proxy: SocksServer;
  let tls: TlsServer | undefined;

  afterEach(async () => {
    await proxy.close();
    await tls?.close();
    tls = undefined;
  });

  /** A proxy that accepts no authentication, then answers the CONNECT with `reply`, and closes if told. */
  const replying = (reply: number[], close = false) =>
    startScriptedProxy(async (socket, read) => {
      await read(3);
      socket.write(Buffer.from([5, 0]));
      await read(10);
      socket[close ? 'end' : 'write'](Buffer.from(reply));
    });

  const attempt = (extra: Partial<SocksProxy> = {}, timeoutMs = 5000) =>
    openTunnel(proxyAt(proxy, extra), '127.0.0.1', 443, timeoutMs);

  it.each([
    ['a SOCKS4 answer', [0, 0x5a], `${DISPLAY} is not a SOCKS5 proxy: it answered with version 0`],
    ['an HTTP answer', [...Buffer.from('HTTP/1.1 400 Bad Request\r\n\r\n')], `${DISPLAY} is not a SOCKS5 proxy: it answered with version 72`],
    ['no acceptable method', [5, 0xff], `The SOCKS proxy ${DISPLAY} accepts none of the authentication methods offered`],
    ['a method it was not offered', [5, 1], `The SOCKS proxy ${DISPLAY} chose authentication method 1, which was not offered`],
    ['username and password, not offered without credentials', [5, 2], 'chose authentication method 2, which was not offered'],
  ])('fails on %s to the greeting', async (_name, answer, message) => {
    proxy = await startScriptedProxy(async (socket, read) => {
      await read(3);
      socket.write(Buffer.from(answer));
    });
    const failure = await attempt().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SocksError);
    expect((failure as Error).message).toContain(message);
  });

  it('fails on a malformed authentication reply', async () => {
    proxy = await startScriptedProxy(async (socket, read) => {
      await read(4);
      socket.write(Buffer.from([5, 2]));
      await read(1 + 1 + 4 + 1 + 4);
      socket.write(Buffer.from([5, 0]));
    });
    await expect(attempt({ username: 'user', password: 'pass' })).rejects.toThrow(
      `The SOCKS proxy ${DISPLAY} sent a malformed authentication reply`,
    );
  });

  it.each([
    ['a wrong version', [4, 0, 0, 1, 0, 0, 0, 0, 0, 0], 'sent a malformed reply'],
    ['a reserved byte set', [5, 0, 1, 1, 0, 0, 0, 0, 0, 0], 'sent a malformed reply'],
    ['an unknown address type', [5, 0, 0, 9, 0, 0, 0, 0, 0, 0], 'sent a reply with an address of unknown type 9'],
    ['an empty domain address', [5, 0, 0, 3, 0, 0, 0], 'sent a reply with an address of unknown type 3'],
    ['a refusal', [5, 2, 0, 1, 0, 0, 0, 0, 0, 0], 'could not connect to 127.0.0.1:443: its rules do not allow the connection'],
    ['an unknown failure code', [5, 0x42, 0, 1, 0, 0, 0, 0, 0, 0], 'could not connect to 127.0.0.1:443: reply code 66'],
  ])('fails on a reply with %s', async (_name, reply, message) => {
    proxy = await replying(reply);
    await expect(attempt()).rejects.toThrow(`The SOCKS proxy ${DISPLAY} ${message}`);
  });

  it.each([
    ['the greeting', []],
    ['the authentication reply', [5, 2]],
    ['the reply header', [5, 0, 5, 0]],
    ['the reply address', [5, 0, 5, 0, 0, 1, 127, 0]],
    ['the domain reply address', [5, 0, 5, 0, 0, 3, 200, ...Buffer.from('nas')]],
  ])('fails when the proxy closes the connection part way through %s', async (_name, bytes) => {
    proxy = await startScriptedProxy(async (socket, read) => {
      // The whole greeting, so no unread byte turns the close into a reset.
      await read(4);
      socket.end(Buffer.from(bytes));
    });
    await expect(attempt({ username: 'u', password: 'p' })).rejects.toThrow(
      `The SOCKS proxy ${DISPLAY} closed the connection during the SOCKS5 handshake`,
    );
  });

  it('fails on a reply longer than any SOCKS5 reply', async () => {
    proxy = await replying([5, 0, 0, 3, 255, ...Buffer.alloc(300, 0x61)]);
    await expect(attempt()).rejects.toThrow(`The SOCKS proxy ${DISPLAY} sent more than a SOCKS5 reply holds`);
  });

  it('fails when the proxy never answers', async () => {
    proxy = await startScriptedProxy(() => undefined);
    await expect(attempt({}, 200)).rejects.toThrow(
      `The SOCKS proxy ${DISPLAY} did not finish the handshake within 0.2s`,
    );
  });

  it('refuses to send a host name longer than SOCKS5 carries, before connecting', async () => {
    let connections = 0;
    proxy = await startScriptedProxy(() => {
      connections += 1;
    });
    const name = `${'a'.repeat(63)}.`.repeat(5).slice(0, 300);
    await expect(openTunnel(proxyAt(proxy, { remoteDns: true }), name, 443, 5000)).rejects.toThrow(
      'is longer than the 255 bytes SOCKS5 can carry',
    );
    expect(connections).toBe(0);
  });

  it('accepts a reply that names a domain, and fails on bytes after it', async () => {
    proxy = await replying([5, 0, 0, 3, 3, ...Buffer.from('nas'), 1, 187]);
    (await attempt()).destroy();
    await proxy.close();
    proxy = await replying([5, 0, 0, 3, 3, ...Buffer.from('nas'), 1, 187, ...Buffer.from('early')]);
    await expect(attempt()).rejects.toThrow(
      `The SOCKS proxy ${DISPLAY} sent more than its reply before the tunnel opened`,
    );
  });

  it('fails a TLS session the far side closes inside the tunnel', async () => {
    proxy = await replying([5, 0, 0, 1, 0, 0, 0, 0, 0, 0], true);
    const failure = await connectThrough(tunnelConnector(proxyAt(proxy), {}, 5000), '127.0.0.1', 443).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(SocksError);
  });

  it('gives up on a TLS session that never answers inside the tunnel', async () => {
    proxy = await replying([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
    await expect(connectThrough(tunnelConnector(proxyAt(proxy), {}, 300), '127.0.0.1', 443)).rejects.toThrow(
      'no TLS answer within 0.3s',
    );
  });
});
