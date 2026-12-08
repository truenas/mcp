/**
 * A SOCKS5 client (RFC 1928, with RFC 1929's username and password) that
 * opens a TCP tunnel through a proxy and, for HTTPS, runs the TLS session to
 * the system inside it, so the checks in `pinning.ts` see the system's own
 * certificate. Anything but a well-formed answer from the proxy fails the
 * connection. Messages name the proxy only by its masked URL.
 */

import { lookup } from 'node:dns/promises';
import { connect as connectTcp, isIP, type Socket } from 'node:net';
import { connect as connectTls, type ConnectionOptions } from 'node:tls';
import type { buildConnector as BuildConnector } from 'undici';

export interface SocksProxy {
  /** The proxy's URL for messages, with any credentials masked. */
  display: string;
  hostname: string;
  port: number;
  username?: string;
  password?: string;
  /** `socks5h://`: the proxy resolves the system's name, not this machine. */
  remoteDns: boolean;
}

export class SocksError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SocksError';
  }
}

const VERSION = 5;
const NO_AUTH = 0;
const USER_PASS = 2;
const NONE_ACCEPTABLE = 0xff;
/** A reply's header, the longest address it can carry, and the port. */
const LONGEST_REPLY = 4 + 1 + 255 + 2;

const FAILURES: Record<number, string> = {
  1: 'a general failure',
  2: 'its rules do not allow the connection',
  3: 'the network is unreachable',
  4: 'the host is unreachable',
  5: 'the host refused the connection',
  6: 'the TTL expired',
  7: 'it does not support CONNECT',
  8: 'it does not support the address type',
};

/** Reads exact byte counts during the handshake; fails on a close, an error or more than a reply holds. */
class HandshakeReader {
  private buffered = Buffer.alloc(0);
  private waiter: { size: number; resolve: (bytes: Buffer) => void; reject: (error: Error) => void } | undefined;
  private failure: Error | undefined;

  constructor(
    private readonly socket: Socket,
    private readonly proxy: string,
  ) {
    socket.on('data', this.onData);
    socket.on('end', this.onEnd);
    socket.on('close', this.onEnd);
    socket.on('error', this.onError);
  }

  read(size: number): Promise<Buffer> {
    if (this.failure !== undefined) {
      return Promise.reject(this.failure);
    }
    return new Promise((resolve, reject) => {
      this.waiter = { size, resolve, reject };
      this.settle();
    });
  }

  fail(error: Error): void {
    this.failure ??= error;
    this.waiter?.reject(this.failure);
    this.waiter = undefined;
  }

  /**
   * Hands the socket on. Bytes past the reply are refused: the far side
   * cannot have sent them, since the client speaks first in TLS and HTTP.
   */
  release(): Socket {
    if (this.buffered.length > 0) {
      throw new SocksError(`The SOCKS proxy ${this.proxy} sent more than its reply before the tunnel opened`);
    }
    this.socket.pause();
    this.socket.off('data', this.onData);
    this.socket.off('end', this.onEnd);
    this.socket.off('close', this.onEnd);
    this.socket.off('error', this.onError);
    return this.socket;
  }

  private settle(): void {
    if (this.waiter !== undefined && this.buffered.length >= this.waiter.size) {
      const { size, resolve } = this.waiter;
      this.waiter = undefined;
      resolve(this.buffered.subarray(0, size));
      this.buffered = this.buffered.subarray(size);
    }
  }

  private readonly onData = (chunk: Buffer): void => {
    this.buffered = Buffer.concat([this.buffered, chunk]);
    if (this.buffered.length > LONGEST_REPLY) {
      this.fail(new SocksError(`The SOCKS proxy ${this.proxy} sent more than a SOCKS5 reply holds`));
      return;
    }
    this.settle();
  };

  private readonly onEnd = (): void => {
    this.fail(new SocksError(`The SOCKS proxy ${this.proxy} closed the connection during the SOCKS5 handshake`));
  };

  private readonly onError = (error: Error): void => {
    this.fail(new SocksError(`Could not reach the SOCKS proxy ${this.proxy}: ${error.message}`));
  };
}

function ipv6Bytes(address: string): Buffer {
  const groups = (part: string): string[] => (part === '' ? [] : part.split(':'));
  const toHex = (part: string): string[] => {
    // An IPv4 address in the last 32 bits, as in ::ffff:192.0.2.1.
    const tail = part.split(':').pop() ?? '';
    if (!tail.includes('.')) {
      return groups(part);
    }
    const [a = 0, b = 0, c = 0, d = 0] = tail.split('.').map(Number);
    const head = groups(part.slice(0, part.length - tail.length).replace(/:$/, ''));
    return [...head, ((a << 8) | b).toString(16), ((c << 8) | d).toString(16)];
  };
  const [before = '', after] = address.split('::');
  const head = toHex(before);
  const tail = after === undefined ? [] : toHex(after);
  const all = [...head, ...Array<string>(8 - head.length - tail.length).fill('0'), ...tail];
  const bytes = Buffer.alloc(16);
  all.forEach((group, index) => bytes.writeUInt16BE(parseInt(group, 16), index * 2));
  return bytes;
}

function ipBytes(address: string): Buffer {
  return isIP(address) === 4
    ? Buffer.from([1, ...address.split('.').map(Number)])
    : Buffer.concat([Buffer.from([4]), ipv6Bytes(address)]);
}

/** The CONNECT request's address: the name itself where the proxy resolves it, else an IP. */
async function targetAddress(proxy: SocksProxy, hostname: string): Promise<Buffer> {
  if (isIP(hostname) !== 0) {
    return ipBytes(hostname);
  }
  if (!proxy.remoteDns) {
    return ipBytes((await lookup(hostname)).address);
  }
  const name = Buffer.from(hostname);
  if (name.length > 255) {
    throw new SocksError(`The host name ${hostname.slice(0, 40)}… is longer than the 255 bytes SOCKS5 can carry`);
  }
  return Buffer.concat([Buffer.from([3, name.length]), name]);
}

async function authenticate(socket: Socket, reader: HandshakeReader, proxy: SocksProxy): Promise<void> {
  const credentials = proxy.username !== undefined;
  const methods = credentials ? [NO_AUTH, USER_PASS] : [NO_AUTH];
  socket.write(Buffer.from([VERSION, methods.length, ...methods]));
  const [version, method] = await reader.read(2);
  if (version !== VERSION) {
    throw new SocksError(`${proxy.display} is not a SOCKS5 proxy: it answered with version ${version}`);
  }
  if (method === NONE_ACCEPTABLE) {
    throw new SocksError(
      `The SOCKS proxy ${proxy.display} accepts none of the authentication methods offered ` +
        (credentials ? '(none, and username and password)' : '(none; put a username and password in its URL)'),
    );
  }
  if (!methods.includes(method ?? -1)) {
    throw new SocksError(`The SOCKS proxy ${proxy.display} chose authentication method ${method}, which was not offered`);
  }
  if (method === USER_PASS) {
    const username = Buffer.from(proxy.username ?? '');
    const password = Buffer.from(proxy.password ?? '');
    socket.write(Buffer.from([1, username.length, ...username, password.length, ...password]));
    const [subversion, status] = await reader.read(2);
    if (subversion !== 1) {
      throw new SocksError(`The SOCKS proxy ${proxy.display} sent a malformed authentication reply`);
    }
    if (status !== 0) {
      throw new SocksError(`The SOCKS proxy ${proxy.display} refused the username and password`);
    }
  }
}

async function readReply(reader: HandshakeReader, proxy: SocksProxy, target: string): Promise<void> {
  const [version, reply, reserved, type] = await reader.read(4);
  if (version !== VERSION || reserved !== 0) {
    throw new SocksError(`The SOCKS proxy ${proxy.display} sent a malformed reply`);
  }
  if (reply !== 0) {
    const reason = FAILURES[reply ?? -1] ?? `reply code ${reply}`;
    throw new SocksError(`The SOCKS proxy ${proxy.display} could not connect to ${target}: ${reason}`);
  }
  const length = type === 1 ? 4 : type === 4 ? 16 : type === 3 ? (await reader.read(1))[0] : undefined;
  if (length === undefined || length === 0) {
    throw new SocksError(`The SOCKS proxy ${proxy.display} sent a reply with an address of unknown type ${type}`);
  }
  await reader.read(length + 2);
}

/** A TCP connection to `hostname:port` through the proxy, once the proxy says it is open. */
export async function openTunnel(
  proxy: SocksProxy,
  hostname: string,
  port: number,
  timeoutMs: number,
): Promise<Socket> {
  const address = await targetAddress(proxy, hostname);
  const socket = connectTcp({ host: proxy.hostname, port: proxy.port });
  socket.setNoDelay(true);
  const reader = new HandshakeReader(socket, proxy.display);
  const timer = setTimeout(() => {
    reader.fail(
      new SocksError(`The SOCKS proxy ${proxy.display} did not finish the handshake within ${timeoutMs / 1000}s`),
    );
  }, timeoutMs);
  try {
    await authenticate(socket, reader, proxy);
    const portBytes = Buffer.alloc(2);
    portBytes.writeUInt16BE(port);
    socket.write(Buffer.concat([Buffer.from([VERSION, 1, 0]), address, portBytes]));
    await readReply(reader, proxy, `${hostname}:${port}`);
    return reader.release();
  } catch (error) {
    socket.destroy();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

type Connector = BuildConnector.connector;

function unbracket(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

/**
 * An undici connector through the proxy: the tunnel, then for HTTPS a TLS
 * session inside it with `tls`, so a caller that turns verification off
 * checks the certificate itself, as `pinning.ts` does.
 */
export function tunnelConnector(proxy: SocksProxy, tls: ConnectionOptions, timeoutMs: number): Connector {
  return (options, callback) => {
    const hostname = unbracket(options.hostname);
    const https = options.protocol === 'https:';
    const port = Number(options.port) || (https ? 443 : 80);
    openTunnel(proxy, hostname, port, timeoutMs).then(
      (socket) => {
        if (!https) {
          callback(null, socket);
          return;
        }
        const servername = options.servername ?? (isIP(hostname) === 0 ? hostname : undefined);
        const secure = connectTls({ ...tls, socket, host: hostname, ...(servername ? { servername } : {}) });
        const onError = (error: Error): void => callback(error, null);
        secure.setTimeout(timeoutMs, () => secure.destroy(new Error(`no TLS answer within ${timeoutMs / 1000}s`)));
        secure.once('error', onError);
        secure.once('secureConnect', () => {
          secure.setTimeout(0);
          secure.off('error', onError);
          callback(null, secure);
        });
      },
      (error: Error) => callback(error, null),
    );
  };
}
