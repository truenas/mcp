/**
 * Reading the certificate a host presents, and `init`'s step that offers to
 * pin it (`pinning.ts`), in the manner of SSH's first-connection host key.
 */

import { isIP } from 'node:net';
import { checkServerIdentity, connect, type TLSSocket } from 'node:tls';
import type { buildConnector as BuildConnector } from 'undici';
import { hostKey } from '@/pinning';
import { bypassesProxy, socksProxy, usesEnvProxy, type EnvSocksProxy } from '@/proxy';
import { tunnelConnector } from '@/socks';

export interface PresentedCertificate {
  /** SHA-256, as `AB:CD:…`. */
  fingerprint: string;
  subject: string;
  issuer: string;
  validTo: string;
  /** Issued by a CA this machine trusts, for this host name. */
  trusted: boolean;
}

export type CertificateReader = (host: string) => Promise<PresentedCertificate>;

function names(fields: Record<string, unknown> | undefined): string {
  const cn = fields?.['CN'];
  return typeof cn === 'string' ? cn : Array.isArray(cn) ? cn.join(', ') : '(no common name)';
}

/** What a connected socket presents; throws where it presents nothing. */
function presentedBy(socket: TLSSocket, hostname: string): PresentedCertificate {
  const cert = socket.getPeerCertificate();
  if (typeof cert.fingerprint256 !== 'string') {
    throw new Error('it presented no certificate');
  }
  return {
    fingerprint: cert.fingerprint256,
    subject: names(cert.subject as Record<string, unknown> | undefined),
    issuer: names(cert.issuer as Record<string, unknown> | undefined),
    validTo: cert.valid_to,
    trusted: socket.authorized && checkServerIdentity(hostname, cert) === undefined,
  };
}

/**
 * Opens a TLS connection to `host` (`name[:port]`) and reads what it presents,
 * trusted or not, through the proxy the server's own connections would take.
 */
export function readCertificate(host: string, timeoutMs = 10_000): Promise<PresentedCertificate> {
  const key = hostKey(host);
  const at = key.lastIndexOf(':');
  const hostname = key.slice(0, at);
  let socks: EnvSocksProxy | undefined;
  let proxied: boolean;
  try {
    socks = socksProxy();
    proxied = socks === undefined && usesEnvProxy();
  } catch (error) {
    return Promise.reject(error as Error);
  }
  const port = Number(key.slice(at + 1));
  if (socks !== undefined && !bypassesProxy(new URL(`https://${host}`).hostname, port)) {
    return readThroughSocks(socks, hostname, port, timeoutMs);
  }
  if (proxied) {
    return readThroughProxy(host, hostname, timeoutMs);
  }
  return new Promise((resolve, reject) => {
    const socket = connect({
      host: hostname,
      port,
      ...(isIP(hostname) === 0 ? { servername: hostname } : {}),
      rejectUnauthorized: false,
    });
    socket.setTimeout(timeoutMs, () => {
      socket.destroy(new Error(`no TLS answer within ${timeoutMs / 1000}s`));
    });
    socket.once('error', reject);
    socket.once('secureConnect', () => {
      socket.end();
      try {
        resolve(presentedBy(socket, hostname));
      } catch (error) {
        reject(error as Error);
      }
    });
  });
}

/** Reads the certificate inside the SOCKS proxy's tunnel, and closes it before any request. */
function readThroughSocks(
  proxy: EnvSocksProxy,
  hostname: string,
  port: number,
  timeoutMs: number,
): Promise<PresentedCertificate> {
  const connect = tunnelConnector(proxy, { rejectUnauthorized: false }, timeoutMs);
  const options = { hostname, host: `${hostname}:${port}`, port: String(port), protocol: 'https:' };
  return new Promise((resolve, reject) => {
    connect(options, (error, socket) => {
      if (error !== null) {
        reject(error);
        return;
      }
      try {
        resolve(presentedBy(socket as TLSSocket, hostname));
      } catch (failure) {
        reject(failure as Error);
      } finally {
        socket.destroy();
      }
    });
  });
}

/**
 * Reads the certificate with an undici `EnvHttpProxyAgent`, which tunnels to
 * the host as the checks in `pinning.ts` do, or dials it where NO_PROXY says.
 * The connector reads the socket and closes it, so no request is sent.
 */
async function readThroughProxy(
  host: string,
  hostname: string,
  timeoutMs: number,
): Promise<PresentedCertificate> {
  const { EnvHttpProxyAgent, Pool, buildConnector } = await import('undici');
  const unchecked = { rejectUnauthorized: false, maxCachedSessions: 0, timeout: timeoutMs };
  let presented: PresentedCertificate | undefined;
  const agent = new EnvHttpProxyAgent({
    connect: buildConnector(unchecked),
    requestTls: unchecked,
    factory: (origin: string | URL, poolOptions: { connect?: unknown }) =>
      new Pool(origin, {
        ...poolOptions,
        connect: (options, callback) => {
          (poolOptions.connect as BuildConnector.connector)(options, (error, socket) => {
            if (error !== null) {
              callback(error, null);
              return;
            }
            try {
              presented = presentedBy(socket as TLSSocket, hostname);
              callback(new Error('certificate read'), null);
            } catch (failure) {
              callback(failure as Error, null);
            } finally {
              socket.destroy();
            }
          });
        },
      }),
  });
  try {
    await agent.request({ origin: `https://${host}`, path: '/', method: 'HEAD' });
  } catch (error) {
    if (presented === undefined) {
      throw (error as Error).name === 'ConnectTimeoutError'
        ? new Error(`no TLS answer within ${timeoutMs / 1000}s`)
        : error;
    }
  } finally {
    await agent.destroy();
  }
  if (presented === undefined) {
    throw new Error('the connection carried no TLS');
  }
  return presented;
}

export interface PinStepIo {
  write(text: string): void;
  confirm(question: string, def: boolean): Promise<boolean>;
}

/**
 * `trusted`: every host presents a certificate this machine trusts, so none is
 * pinned. `pinned`: the user accepted the one certificate every host presents.
 * `unverified`: neither, and nothing is pinned.
 */
export type PinAnswer =
  | { kind: 'trusted' }
  | { kind: 'pinned'; fingerprint: string }
  | { kind: 'unverified' };

/** Reads each host's certificate and offers to pin it where this machine does not trust it. */
export async function askPin(
  name: string,
  hostnames: string[],
  io: PinStepIo,
  read: CertificateReader = readCertificate,
): Promise<PinAnswer> {
  const presented: PresentedCertificate[] = [];
  for (const host of hostnames) {
    try {
      presented.push(await read(host));
    } catch (error) {
      io.write(
        `  Could not read the TLS certificate of ${host}: ` +
          `${error instanceof Error ? error.message : String(error)}\n` +
          '  Nothing is pinned for this system; re-run "init" once it is reachable to pin it.\n',
      );
      return { kind: 'unverified' };
    }
  }
  if (presented.every((cert) => cert.trusted)) {
    io.write('  ✓ Its TLS certificate is trusted by this machine; nothing to pin.\n');
    return { kind: 'trusted' };
  }
  const fingerprints = new Set(presented.map((cert) => cert.fingerprint));
  if (fingerprints.size > 1) {
    io.write(
      `  Its hosts present different TLS certificates (${[...fingerprints].join(', ')}), ` +
        'and a system pins one. Nothing is pinned.\n',
    );
    return { kind: 'unverified' };
  }
  const [cert] = presented;
  io.write(
    `  ${hostnames.join(', ')} present${hostnames.length === 1 ? 's' : ''} a TLS certificate ` +
      'this machine does not trust (TrueNAS ships a self-signed one):\n' +
      `    SHA-256  ${cert.fingerprint}\n` +
      `    Subject  ${cert.subject}, issued by ${cert.issuer}, valid until ${cert.validTo}\n` +
      '  Compare the fingerprint with the certificate in the TrueNAS web UI (Credentials →\n' +
      '  Certificates) if it shows one. Pinned, only this certificate is accepted for\n' +
      `  "${name}"; a different one is refused until it is pinned again.\n`,
  );
  if (await io.confirm(`  Pin this certificate for "${name}"?`, true)) {
    return { kind: 'pinned', fingerprint: cert.fingerprint };
  }
  return { kind: 'unverified' };
}
