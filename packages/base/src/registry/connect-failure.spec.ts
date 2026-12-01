import { describe, expect, it } from 'vitest';
import {
  AuthError,
  AuthErrorCode,
  VersionDiscoveryNetworkError,
  VersionDiscoveryTimeoutError,
} from '@truenas/api-client';
import { SystemSpec } from '@/interfaces';
import { connectFailureReason, hostProblem } from '@/registry/connect-failure';

const spec: SystemSpec = { name: 'nas', hostnames: ['nas.local'], username: 'admin', apiKey: 's3cret' };

/** What the client throws when `fetch` fails: a TypeError whose cause carries the code. */
function networkError(code: string | undefined, message: string, host = 'nas.local'): Error {
  const cause = Object.assign(new Error(message), code === undefined ? {} : { code });
  return new VersionDiscoveryNetworkError(host, new TypeError('fetch failed', { cause }));
}

describe('connectFailureReason', () => {
  it('names a host that does not resolve', () => {
    const reason = connectFailureReason(spec, networkError('ENOTFOUND', 'getaddrinfo ENOTFOUND nas.local'));
    expect(reason).toBe(
      'the host name in "nas.local" does not resolve (getaddrinfo ENOTFOUND nas.local) — ' +
        "check the host for a typo, and this machine's DNS",
    );
  });

  it('reads a failed DNS server like an unknown name', () => {
    expect(connectFailureReason(spec, networkError('EAI_AGAIN', 'getaddrinfo EAI_AGAIN nas.local'))).toMatch(
      /^the host name in "nas.local" does not resolve/,
    );
  });

  it('names a refused connection and the port to check', () => {
    const reason = connectFailureReason(
      spec,
      networkError('ECONNREFUSED', 'connect ECONNREFUSED 10.0.0.5:8443', '10.0.0.5:8443'),
    );
    expect(reason).toBe(
      '10.0.0.5:8443 refused the connection (connect ECONNREFUSED 10.0.0.5:8443) — check the host ' +
        "and port, and that TrueNAS's web interface is listening there",
    );
  });

  it('reads the code of a connection tried over several addresses', () => {
    const attempts = [
      Object.assign(new Error('connect ECONNREFUSED ::1:443'), { code: 'ECONNREFUSED' }),
      Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), { code: 'ECONNREFUSED' }),
    ];
    const error = new VersionDiscoveryNetworkError(
      'localhost',
      new TypeError('fetch failed', { cause: new AggregateError(attempts) }),
    );
    expect(connectFailureReason(spec, error)).toMatch(/^localhost refused the connection/);
  });

  it('names an unreachable network', () => {
    expect(
      connectFailureReason(spec, networkError('EHOSTUNREACH', 'connect EHOSTUNREACH 10.0.0.5:443')),
    ).toBe(
      'cannot reach nas.local (connect EHOSTUNREACH 10.0.0.5:443) — check the host, and the ' +
        'network and any firewall between here and the system',
    );
  });

  it.each([
    ['DEPTH_ZERO_SELF_SIGNED_CERT', 'self-signed certificate'],
    ['SELF_SIGNED_CERT_IN_CHAIN', 'self-signed certificate in certificate chain'],
    ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'unable to verify the first certificate'],
    ['CERT_HAS_EXPIRED', 'certificate has expired'],
    ['ERR_TLS_CERT_ALTNAME_INVALID', "Hostname/IP does not match certificate's altnames"],
  ])('names a certificate that fails verification (%s)', (code, message) => {
    expect(connectFailureReason(spec, networkError(code, message))).toBe(
      `the TLS certificate nas.local presented failed verification (${message}) — check the ` +
        "system's certificate, or pin or trust it in this client's configuration",
    );
  });

  it('names a TLS handshake that fails, as on a port that does not speak TLS', () => {
    const reason = connectFailureReason(
      spec,
      networkError('ERR_SSL_WRONG_VERSION_NUMBER', 'wrong version number', 'nas.local:80'),
    );
    expect(reason).toBe(
      "the TLS handshake with nas.local:80 failed (wrong version number) — check that the port is the system's HTTPS port",
    );
  });

  it('reads an alert the peer sent about certificates as a failed handshake, not a failed verification', () => {
    expect(
      connectFailureReason(
        spec,
        networkError('ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED', 'tlsv13 alert certificate required'),
      ),
    ).toMatch(/^the TLS handshake with nas.local failed/);
  });

  it("keeps the client's message and adds the cause's for a network failure it does not know", () => {
    expect(connectFailureReason(spec, networkError(undefined, 'bad port'))).toBe(
      'Network error connecting to nas.local: fetch failed (bad port)',
    );
  });

  it('leaves a network failure without a cause as the client reported it', () => {
    const error = new VersionDiscoveryNetworkError('nas.local', new TypeError('Failed to parse URL'));
    expect(connectFailureReason(spec, error)).toBe('Network error connecting to nas.local: Failed to parse URL');
  });

  it('names a host that never answered', () => {
    expect(connectFailureReason(spec, new VersionDiscoveryTimeoutError('nas.local', 5000))).toBe(
      'nas.local did not answer within 5s — check the host and port, and that the network ' +
        'between here and the system lets the connection through',
    );
  });

  it('names a rejected API key with the username, never the key', () => {
    const error = new AuthError(
      AuthErrorCode.ApiKeyAuthFailed,
      'TrueNAS authentication failed. Has the TrueNAS Connect API key been removed from your TrueNAS server?',
    );
    const reason = connectFailureReason(spec, error);
    expect(reason).toBe(
      'TrueNAS rejected the API key for user "admin" — check the username, and that the key ' +
        'exists, has not been revoked or expired, and belongs to that user',
    );
    expect(reason).not.toContain('TrueNAS Connect');
    expect(reason).not.toContain(spec.apiKey);
  });

  it('passes any other failure through, with the API key cut out', () => {
    expect(connectFailureReason(spec, new Error('rejected s3cret'))).toBe('rejected [redacted]');
    expect(connectFailureReason(spec, 'timed out')).toBe('timed out');
  });

  it('cuts the API key out of a classified reason too', () => {
    expect(connectFailureReason(spec, networkError('ECONNRESET', 'reset after s3cret'))).toContain(
      '(reset after [redacted])',
    );
  });
});

describe('hostProblem', () => {
  it.each(['nas.local', 'nas.local:8443', '10.0.0.5', '[::1]:443'])('accepts %s', (host) => {
    expect(hostProblem(host)).toBeUndefined();
  });

  it.each([
    ['https://nas.local', '"https://nas.local" must be a bare host, without the URL scheme'],
    ['nas local', '"nas local" is not a valid hostname or IP address'],
    ['nas.local/ui', '"nas.local/ui" must be a bare host[:port], without a path or credentials'],
    ['admin@nas.local', '"admin@nas.local" must be a bare host[:port], without a path or credentials'],
  ])('refuses %s', (host, problem) => {
    expect(hostProblem(host)).toBe(problem);
  });
});
