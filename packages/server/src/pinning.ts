/**
 * Per-system certificate pins: a system whose config entry carries
 * `tlsFingerprint` is reached only if the certificate it presents has that
 * SHA-256 fingerprint, whoever issued it and whatever name it carries.
 *
 * Node's fetch and WebSocket take no per-connection TLS options, but both
 * dial through undici's global dispatcher, which covers the API socket, the
 * client's version discovery and the downloads in `content.ts` alike. So a
 * dispatcher in front of the global one sends each HTTPS request to a pinned
 * host and port to an undici `Agent` whose connector checks the pin, and
 * every other request on to the dispatcher that was there before. A pinned
 * host is dialled directly, never through a proxy. undici is imported only
 * when some system is pinned.
 */

import type { TLSSocket } from 'node:tls';
import type { ClientFactory } from '@truenas/mcp-base';
import type { buildConnector as BuildConnector, Dispatcher as DispatcherType } from 'undici';

/** What a pin needs from a system's config entry. */
export interface PinnedSystem {
  name: string;
  hostnames: string[];
  tlsFingerprint?: string;
}

interface Pin {
  system: string;
  fingerprint: string;
}

/** A connection refused because the certificate presented is not the pinned one. */
export class CertificateChangedError extends Error {
  constructor(
    readonly system: string,
    readonly host: string,
    readonly expected: string,
    readonly presented: string | undefined,
  ) {
    super(
      `The TLS certificate of "${system}" at ${host} has changed: it ` +
        (presented === undefined ? 'presented none' : `presents SHA-256 ${presented}`) +
        `, but the config pins ${expected}. The connection was refused in case ` +
        'something is intercepting it. If the certificate was renewed or replaced ' +
        'on purpose, re-pin it: re-run "truenas-mcp init", or set this system\'s ' +
        '"tlsFingerprint" to the new fingerprint',
    );
    this.name = 'CertificateChangedError';
  }
}

/**
 * A SHA-256 fingerprint as Node prints it (`AB:CD:…`), from any case, with or
 * without the colons; undefined when it is not 32 bytes of hex.
 */
export function normalizeFingerprint(value: string): string | undefined {
  const hex = value.trim().replace(/:/g, '').toUpperCase();
  if (!/^[0-9A-F]{64}$/.test(hex)) {
    return undefined;
  }
  return hex.replace(/(..)(?!$)/g, '$1:');
}

function unbracket(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

function urlKey(url: URL): string {
  return `${unbracket(url.hostname)}:${url.port === '' ? '443' : url.port}`;
}

/** `host:port` for a config host such as `nas.local`, `10.0.0.5:8443` or `[::1]`. */
export function hostKey(host: string): string {
  return urlKey(new URL(`https://${host}`));
}

/** `host:port` of a request's origin when it is HTTPS; undefined for any other. */
function originKey(origin: string | URL | undefined): string | undefined {
  const url = origin === undefined ? undefined : new URL(origin);
  return url?.protocol === 'https:' ? urlKey(url) : undefined;
}

function connectKey(options: BuildConnector.Options): string {
  const port = options.port === '' ? '443' : options.port;
  return `${unbracket(options.hostname.toLowerCase())}:${port}`;
}

/**
 * The pins by `host:port`. Throws where two systems pin one host and port to
 * different certificates, since a connection could satisfy only one of them.
 */
export function pinsByHost(systems: readonly PinnedSystem[]): Map<string, Pin> {
  const pins = new Map<string, Pin>();
  for (const system of systems) {
    if (system.tlsFingerprint === undefined) {
      continue;
    }
    for (const host of system.hostnames) {
      const key = hostKey(host);
      const other = pins.get(key);
      if (other !== undefined && other.fingerprint !== system.tlsFingerprint) {
        throw new Error(
          `"${other.system}" and "${system.name}" pin different certificates for ${key}`,
        );
      }
      pins.set(key, other ?? { system: system.name, fingerprint: system.tlsFingerprint });
    }
  }
  return pins;
}

export interface PinGuard {
  /**
   * Wraps a client factory so a connect a pin refused fails with the pin's
   * message: the client reports a refused connection as a bare network error.
   */
  wrap(factory: ClientFactory): ClientFactory;
  /** Puts back the dispatcher that was global before, and drops the pins' connections. */
  restore(): Promise<void>;
}

const NO_PINS: PinGuard = {
  wrap: (factory) => factory,
  restore: () => Promise.resolve(),
};

/**
 * Makes the pins of `systems` the process's global dispatcher. `onRefused`
 * hears every refusal, including those after startup, when a socket
 * reconnects.
 */
export async function installPins(
  systems: readonly PinnedSystem[],
  onRefused: (refusal: CertificateChangedError) => void = () => undefined,
): Promise<PinGuard> {
  const pins = pinsByHost(systems);
  if (pins.size === 0) {
    return NO_PINS;
  }
  const { Agent, Dispatcher, buildConnector, getGlobalDispatcher, setGlobalDispatcher } =
    await import('undici');
  // A resumed TLS session presents no certificate to check, so none is cached.
  const pinned = buildConnector({ rejectUnauthorized: false, maxCachedSessions: 0 });
  const refusals = new Map<string, CertificateChangedError>();
  const agent = new Agent({
    connect(options, callback) {
      const key = connectKey(options);
      const pin = pins.get(key);
      if (pin === undefined) {
        callback(new Error(`${key} is not pinned`), null);
        return;
      }
      pinned(options, (error, socket) => {
        if (error !== null) {
          callback(error, null);
          return;
        }
        // An empty object, without the fingerprint, when no certificate came.
        const presented = (socket as TLSSocket).getPeerCertificate().fingerprint256 as
          | string
          | undefined;
        if (presented === pin.fingerprint) {
          callback(null, socket);
          return;
        }
        socket.destroy();
        const refusal = new CertificateChangedError(pin.system, key, pin.fingerprint, presented);
        refusals.set(key, refusal);
        onRefused(refusal);
        callback(refusal, null);
      });
    },
  });
  const previous = getGlobalDispatcher();
  // Only a pinned origin goes to the pins; the rest keeps the dispatcher it
  // had, such as the proxy NODE_USE_ENV_PROXY sets up.
  class PinRouter extends Dispatcher {
    override dispatch(
      options: DispatcherType.DispatchOptions,
      handler: DispatcherType.DispatchHandler,
    ): boolean {
      const key = originKey(options.origin);
      const target = key !== undefined && pins.has(key) ? agent : previous;
      return target.dispatch(options, handler);
    }
  }
  setGlobalDispatcher(new PinRouter());
  return {
    wrap: (factory) => async (spec) => {
      // A host no URL can hold is pinned by nothing; the factory's own error says why.
      const keys = spec.hostnames.flatMap((host) => (URL.canParse(`https://${host}`) ? [hostKey(host)] : []));
      keys.forEach((key) => refusals.delete(key));
      try {
        return await factory(spec);
      } catch (error) {
        throw keys.map((key) => refusals.get(key)).find((refusal) => refusal !== undefined) ??
          error;
      }
    },
    restore: async () => {
      setGlobalDispatcher(previous);
      // Not close(), which would wait on a connect still retrying.
      await agent.destroy();
    },
  };
}
