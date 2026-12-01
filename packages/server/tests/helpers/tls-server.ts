/**
 * A local HTTPS server over one of the self-signed fixture certificates in
 * `tests/fixtures/tls/`, answering a GET with `ok` and accepting a WebSocket
 * upgrade, for the certificate-pinning specs.
 */

import { X509Certificate, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';

const WEBSOCKET_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export type FixtureCertificate = 'a' | 'b';

function fixture(name: string): Buffer {
  return readFileSync(new URL(`../fixtures/tls/${name}`, import.meta.url));
}

/** The SHA-256 fingerprint of a fixture certificate, as Node prints it. */
export function fixtureFingerprint(cert: FixtureCertificate): string {
  return new X509Certificate(fixture(`${cert}.crt`)).fingerprint256;
}

export interface TlsServer {
  /** `127.0.0.1:<port>`, as a config host. */
  host: string;
  /** Serves the other certificate from now on, as a renewal would. */
  present(cert: FixtureCertificate): void;
  close(): Promise<void>;
}

export async function startTlsServer(cert: FixtureCertificate): Promise<TlsServer> {
  const server: Server = createServer(
    { cert: fixture(`${cert}.crt`), key: fixture(`${cert}.key`) },
    (_request, response) => response.end('ok'),
  );
  // The server stops tracking a socket once upgraded, so close() would wait on it.
  const upgraded = new Set<Duplex>();
  server.on('upgrade', (request, socket: Duplex) => {
    upgraded.add(socket);
    const accept = createHash('sha1')
      .update(`${String(request.headers['sec-websocket-key'])}${WEBSOCKET_GUID}`)
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    host: `127.0.0.1:${port}`,
    present: (next) => {
      server.setSecureContext({ cert: fixture(`${next}.crt`), key: fixture(`${next}.key`) });
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        upgraded.forEach((socket) => socket.destroy());
        server.close(() => resolve());
      }),
  };
}

/**
 * Opens a WebSocket through the global one; answers `open`, or `error` when
 * the handshake fails. Node 22's WebSocket then fires no close event.
 */
export function openWebSocket(url: string): Promise<'open' | 'error'> {
  return new Promise((resolve) => {
    const socket = new WebSocket(url);
    socket.onopen = () => {
      socket.close();
      resolve('open');
    };
    socket.onerror = () => resolve('error');
  });
}
