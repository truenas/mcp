/**
 * The reasons `runServer` and `init` report for a system that fails to
 * connect, through the real client over this machine's network: the same
 * `connectAvailableSystems` and `defaultClientFactory` both use.
 */

import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { SystemRegistry, connectAvailableSystems } from '@truenas/mcp-base';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTlsServer, type TlsServer } from '../tests/helpers/tls-server';

async function reasonFor(host: string): Promise<string> {
  const unavailable = await connectAvailableSystems(new SystemRegistry(), {
    getSystems: () =>
      Promise.resolve([{ name: 'nas', hostnames: [host], username: 'admin', apiKey: 'k3y-s3cret' }]),
  });
  expect(unavailable).toHaveLength(1);
  return unavailable[0].reason;
}

/** A local port nothing listens on. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe('connect failure reasons over a real client', () => {
  let tls: TlsServer;

  beforeAll(async () => {
    tls = await startTlsServer('a');
  });

  afterAll(async () => {
    await tls.close();
  });

  it('names a host that does not resolve', async () => {
    // .invalid never resolves (RFC 6761); a machine without DNS answers EAI_AGAIN, read the same.
    expect(await reasonFor('nas.does-not-exist.invalid')).toMatch(
      /^the host name in "nas\.does-not-exist\.invalid" does not resolve \(getaddrinfo \w+ .*\) — check the host for a typo/,
    );
  });

  it('names a refused connection', async () => {
    const host = `127.0.0.1:${await closedPort()}`;
    expect(await reasonFor(host)).toBe(
      `${host} refused the connection (connect ECONNREFUSED ${host}) — check the host and port, ` +
        "and that TrueNAS's web interface is listening there",
    );
  });

  it('names a certificate that fails verification', async () => {
    expect(await reasonFor(tls.host)).toMatch(
      new RegExp(
        `^the TLS certificate ${tls.host} presented failed verification \\(self-signed certificate.*\\) — ` +
          "check the system's certificate, or pin or trust it",
      ),
    );
  });

  it.each([
    ['https://nas.local', '"https://nas.local" must be a bare host, without the URL scheme'],
    ['nas.local/ui', '"nas.local/ui" must be a bare host[:port], without a path or credentials'],
    ['nas local', '"nas local" is not a valid hostname or IP address'],
  ])('names a malformed host value (%s)', async (host, reason) => {
    expect(await reasonFor(host)).toBe(reason);
  });
});
