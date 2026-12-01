/**
 * Reading the certificate a host presents, and `init`'s step that offers to
 * pin it (`pinning.ts`), in the manner of SSH's first-connection host key.
 */

import { isIP } from 'node:net';
import { checkServerIdentity, connect } from 'node:tls';
import { hostKey } from '@/pinning';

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

/** Opens a TLS connection to `host` (`name[:port]`) and reads what it presents, trusted or not. */
export function readCertificate(host: string, timeoutMs = 10_000): Promise<PresentedCertificate> {
  const key = hostKey(host);
  const at = key.lastIndexOf(':');
  const hostname = key.slice(0, at);
  return new Promise((resolve, reject) => {
    const socket = connect({
      host: hostname,
      port: Number(key.slice(at + 1)),
      ...(isIP(hostname) === 0 ? { servername: hostname } : {}),
      rejectUnauthorized: false,
    });
    socket.setTimeout(timeoutMs, () => {
      socket.destroy(new Error(`no TLS answer within ${timeoutMs / 1000}s`));
    });
    socket.once('error', reject);
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate();
      socket.end();
      if (typeof cert.fingerprint256 !== 'string') {
        reject(new Error('it presented no certificate'));
        return;
      }
      resolve({
        fingerprint: cert.fingerprint256,
        subject: names(cert.subject as Record<string, unknown> | undefined),
        issuer: names(cert.issuer as Record<string, unknown> | undefined),
        validTo: cert.valid_to,
        trusted: socket.authorized && checkServerIdentity(hostname, cert) === undefined,
      });
    });
  });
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
