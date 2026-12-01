import {
  AuthError,
  AuthErrorCode,
  VersionDiscoveryNetworkError,
  VersionDiscoveryTimeoutError,
} from '@truenas/api-client';
import { SystemSpec } from '@/interfaces';

/**
 * Why a configured host cannot be connected to, or undefined for a bare
 * host[:port]. The client builds `https://<host>/…` from it, so a scheme would
 * be read as the host name, and a path would land in front of the API's own.
 */
export function hostProblem(host: string): string | undefined {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(host)) {
    return `"${host}" must be a bare host, without the URL scheme`;
  }
  let parsed: URL;
  try {
    parsed = new URL(`https://${host}`);
  } catch {
    return `"${host}" is not a valid hostname or IP address`;
  }
  if (
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.pathname !== '/' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    return `"${host}" must be a bare host[:port], without a path or credentials`;
  }
  return undefined;
}

/**
 * A connect failure in words that name its cause and what to check, with the
 * system's API key cut out wherever it appears: the reason reaches tool
 * results, the audit trail and stderr.
 */
export function connectFailureReason(spec: SystemSpec, error: unknown): string {
  const message = describe(spec, error);
  return spec.apiKey === '' ? message : message.split(spec.apiKey).join('[redacted]');
}

function describe(spec: SystemSpec, error: unknown): string {
  if (error instanceof VersionDiscoveryTimeoutError) {
    return (
      `${error.hostname} did not answer within ${error.timeoutMs / 1000}s — check the host ` +
      'and port, and that the network between here and the system lets the connection through'
    );
  }
  if (error instanceof VersionDiscoveryNetworkError) {
    return networkFailure(error);
  }
  // The client's own message blames a TrueNAS Connect key; middleware answers
  // a wrong username and a wrong key alike.
  if (error instanceof AuthError && error.code === AuthErrorCode.ApiKeyAuthFailed) {
    return (
      `TrueNAS rejected the API key for user "${spec.username}" — check the username, and ` +
      'that the key exists, has not been revoked or expired, and belongs to that user'
    );
  }
  return error instanceof Error ? error.message : String(error);
}

const UNRESOLVED = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'EAI_NONAME', 'EAI_NODATA']);
const UNREACHABLE = new Set([
  'EHOSTUNREACH',
  'EHOSTDOWN',
  'ENETUNREACH',
  'ETIMEDOUT',
  'ECONNRESET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

/**
 * `fetch` reports every network failure as "fetch failed"; what went wrong is
 * the code on its cause, set by Node's DNS, socket and TLS layers.
 */
function networkFailure(error: VersionDiscoveryNetworkError): string {
  const host = error.hostname;
  const cause: unknown = error.originalError.cause;
  const code = causeCode(cause);
  const detail = cause instanceof Error ? cause.message : error.originalError.message;
  if (UNRESOLVED.has(code)) {
    return `the host name in "${host}" does not resolve (${detail}) — check the host for a typo, and this machine's DNS`;
  }
  if (code === 'ECONNREFUSED') {
    return (
      `${host} refused the connection (${detail}) — check the host and port, and that ` +
      "TrueNAS's web interface is listening there"
    );
  }
  if (UNREACHABLE.has(code)) {
    return (
      `cannot reach ${host} (${detail}) — check the host, and the network and any firewall ` +
      'between here and the system'
    );
  }
  // Before the certificate check: an alert the peer sent, such as
  // ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED, is not this side's verification.
  if (code === 'EPROTO' || code.startsWith('ERR_SSL_')) {
    return `the TLS handshake with ${host} failed (${detail}) — check that the port is the system's HTTPS port`;
  }
  if (/CERT|UNABLE_TO_(VERIFY|GET_ISSUER)/.test(code)) {
    return (
      `the TLS certificate ${host} presented failed verification (${detail}) — check the ` +
      "system's certificate, or pin or trust it in this client's configuration"
    );
  }
  return detail === error.originalError.message ? error.message : `${error.message} (${detail})`;
}

/** A cause's code; a connection tried over several addresses fails with an AggregateError. */
function causeCode(cause: unknown): string {
  const first = cause instanceof AggregateError ? (cause.errors[0] as unknown) : undefined;
  for (const candidate of [cause, first]) {
    if (candidate instanceof Error && 'code' in candidate && typeof candidate.code === 'string') {
      return candidate.code;
    }
  }
  return '';
}
