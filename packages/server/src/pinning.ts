/**
 * Per-system certificate checks. A system whose config entry carries
 * `tlsFingerprint` is reached only if the certificate it presents has that
 * SHA-256 fingerprint, whoever issued it and whatever name it carries; one
 * with `allowSelfSigned` accepts whatever certificate its hosts present. Every
 * other host is verified as usual.
 *
 * Node's fetch and WebSocket take no per-connection TLS options, but both
 * dial through undici's global dispatcher, which covers the API socket, the
 * client's version discovery and the downloads in `content.ts` alike. So a
 * dispatcher in front of the global one sends each HTTPS request to a host
 * and port with a check of its own to an undici dispatcher that applies it,
 * and every other request on to the dispatcher that was there before. Where
 * that one, or the one beneath earlier checks, is the proxy NODE_USE_ENV_PROXY
 * sets up, the checked hosts go through it in a CONNECT tunnel, checked inside
 * it, and the proxy's own certificate is verified as usual; where it is the
 * SOCKS proxy `proxy.ts` sets up, they go through that proxy's tunnel, checked
 * inside it. Any other dispatcher beneath is refused, since the checks could
 * not follow it. undici is imported only when needed.
 */

import type { TLSSocket } from 'node:tls';
import type { ClientFactory } from '@truenas/mcp-base';
import type { buildConnector as BuildConnector, Dispatcher as DispatcherType } from 'undici';
import { proxiedConnector, socksProxyOf, usesEnvProxy, type EnvSocksProxy } from '@/proxy';

/** What a host's check needs from a system's config entry. */
export interface PinnedSystem {
  name: string;
  hostnames: string[];
  tlsFingerprint?: string;
  allowSelfSigned?: boolean;
}

/** How one host's certificate is checked. */
interface Pin {
  system: string;
  /** Undefined where the system accepts any certificate (`allowSelfSigned`). */
  fingerprint?: string;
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

/** A system's own check, or undefined where its hosts are verified as usual. */
function pinOf(system: PinnedSystem): Pin | undefined {
  if (system.allowSelfSigned === true) {
    return { system: system.name };
  }
  return system.tlsFingerprint === undefined
    ? undefined
    : { system: system.name, fingerprint: system.tlsFingerprint };
}

/**
 * The checks by `host:port`. Throws where two systems check one host and port
 * differently, since a connection could satisfy only one of them, and where
 * one accepts any certificate for a host and port another verifies, since the
 * check covers every connection to it.
 */
export function pinsByHost(systems: readonly PinnedSystem[]): Map<string, Pin> {
  const pins = checksByHost(systems);
  for (const system of systems) {
    if (pinOf(system) !== undefined) {
      continue;
    }
    for (const host of system.hostnames.filter((name) => URL.canParse(`https://${name}`))) {
      const other = pins.get(hostKey(host));
      if (other !== undefined && other.fingerprint === undefined) {
        throw new Error(
          `"${other.system}" sets "allowSelfSigned" for ${hostKey(host)}, which "${system.name}" ` +
            'reaches with its certificate verified; set it on both or on neither',
        );
      }
    }
  }
  return pins;
}

function checksByHost(systems: readonly PinnedSystem[]): Map<string, Pin> {
  const pins = new Map<string, Pin>();
  for (const system of systems) {
    const pin = pinOf(system);
    if (pin === undefined) {
      continue;
    }
    for (const host of system.hostnames) {
      const key = hostKey(host);
      const other = pins.get(key);
      if (other !== undefined && other.fingerprint !== pin.fingerprint) {
        throw new Error(
          other.fingerprint !== undefined && pin.fingerprint !== undefined
            ? `"${other.system}" and "${system.name}" pin different certificates for ${key}`
            : `"${other.system}" and "${system.name}" check the certificate of ${key} differently: ` +
                'one pins it and the other sets "allowSelfSigned"',
        );
      }
      pins.set(key, other ?? pin);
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

type Connector = BuildConnector.connector;

/**
 * The dispatcher each installed router passes unchecked requests to in the
 * end, so checks installed over other checks (`new_nas`) still find the proxy.
 */
const underneath = new WeakMap<DispatcherType, DispatcherType>();

/**
 * How checked hosts are reached, judged from the dispatcher the rest of the
 * process ends on: the SOCKS proxy `proxy.ts` installed, directly, or through
 * the proxy Node builds from the environment. Node's dispatchers are not this
 * undici's classes, so they are known by name; an `EnvHttpProxyAgent` is
 * followed only where Node built it from the environment, which the checked
 * one is built from too. Any other is refused rather than bypassed, since its
 * settings cannot be read back.
 */
function routeOf(base: DispatcherType): 'direct' | 'env' | EnvSocksProxy {
  const socks = socksProxyOf(base);
  const kind = base.constructor.name;
  if (socks !== undefined) {
    return socks;
  }
  if (kind === 'Agent') {
    return 'direct';
  }
  if (kind === 'EnvHttpProxyAgent' && usesEnvProxy()) {
    return 'env';
  }
  throw new Error(
    `The certificate checks cannot follow this process's global dispatcher (${kind}): ` +
      'they dial directly, through the SOCKS proxy the server sets up from the environment, or ' +
      'through the proxy Node sets up with NODE_USE_ENV_PROXY=1 or --use-env-proxy, and through no other',
  );
}

/**
 * Wraps a connector, direct or through a proxy's tunnel, so the socket it
 * opens is handed on only if its certificate satisfies the host's pin.
 */
function checking(
  connect: Connector,
  pins: Map<string, Pin>,
  refused: (refusal: CertificateChangedError) => void,
): Connector {
  return (options, callback) => {
    const key = connectKey(options);
    const pin = pins.get(key);
    if (pin === undefined) {
      callback(new Error(`${key} has no certificate check of its own`), null);
      return;
    }
    connect(options, (error, socket) => {
      if (error !== null) {
        callback(error, null);
        return;
      }
      // An empty object, without the fingerprint, when no certificate came.
      const presented = (socket as TLSSocket).getPeerCertificate().fingerprint256 as
        | string
        | undefined;
      if (pin.fingerprint === undefined || presented === pin.fingerprint) {
        callback(null, socket);
        return;
      }
      socket.destroy();
      const refusal = new CertificateChangedError(pin.system, key, pin.fingerprint, presented);
      refused(refusal);
      callback(refusal, null);
    });
  };
}

/**
 * Makes the checks of `systems` the process's global dispatcher. `onRefused`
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
  const { Agent, Dispatcher, EnvHttpProxyAgent, Pool, buildConnector, getGlobalDispatcher, setGlobalDispatcher } =
    await import('undici');
  // The certificate is checked here instead; a resumed TLS session presents
  // none to check, so none is cached.
  const unchecked = { rejectUnauthorized: false, maxCachedSessions: 0 };
  const refusals = new Map<string, CertificateChangedError>();
  const options = {
    connect: buildConnector(unchecked),
    // What a proxy agent dials the system with inside its tunnel; the
    // connection to the proxy itself is verified as usual.
    requestTls: unchecked,
    factory: (origin: string | URL, poolOptions: { connect?: unknown }) =>
      new Pool(origin, {
        ...poolOptions,
        connect: checking(poolOptions.connect as Connector, pins, (refusal) => {
          refusals.set(refusal.host, refusal);
          onRefused(refusal);
        }),
      }),
  };
  const previous = getGlobalDispatcher();
  const base = underneath.get(previous) ?? previous;
  const route = routeOf(base);
  const checked =
    route === 'direct'
      ? new Agent(options)
      : route === 'env'
        ? new EnvHttpProxyAgent(options)
        : new Agent({ ...options, connect: proxiedConnector(route, unchecked, options.connect) });
  // Only a checked origin goes to the checks; the rest keeps the dispatcher
  // it had.
  class PinRouter extends Dispatcher {
    override dispatch(
      dispatchOptions: DispatcherType.DispatchOptions,
      handler: DispatcherType.DispatchHandler,
    ): boolean {
      const key = originKey(dispatchOptions.origin);
      const target = key !== undefined && pins.has(key) ? checked : previous;
      return target.dispatch(dispatchOptions, handler);
    }
  }
  const router = new PinRouter();
  underneath.set(router, base);
  setGlobalDispatcher(router);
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
      await checked.destroy();
    },
  };
}
