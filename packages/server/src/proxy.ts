/**
 * The proxy the server's connections go through, read from the environment.
 * With NODE_USE_ENV_PROXY=1 or --use-env-proxy, Node sends fetch and
 * WebSocket through the http:// or https:// proxy in HTTPS_PROXY or
 * HTTP_PROXY itself, and takes no SOCKS proxy. Without either, Node ignores
 * those variables, and a `socks5://` or `socks5h://` proxy in HTTPS_PROXY or
 * ALL_PROXY is the server's own to follow: it installs a global dispatcher
 * that sends every connection through the proxy, except to the hosts NO_PROXY
 * names, as undici reads it. The checks in `pinning.ts` go through the same
 * tunnel. A SOCKS proxy of another kind fails at startup, and no message
 * quotes a proxy URL with its credentials.
 */

import type { ConnectionOptions } from 'node:tls';
import type { buildConnector as BuildConnector, Dispatcher } from 'undici';
import type { PinnedSystem } from '@/pinning';
import { tunnelConnector, type SocksProxy } from '@/socks';

/** A SOCKS proxy from the environment, and the variable it came from. */
export interface EnvSocksProxy extends SocksProxy {
  variable: string;
}

type Connector = BuildConnector.connector;

const CONNECT_TIMEOUT_MS = 10_000;

/** Whether Node routes fetch through the proxy its environment names, as Node itself decides it. */
export function nodeUsesEnvProxy(): boolean {
  const flags = [...process.execArgv, ...(process.env['NODE_OPTIONS'] ?? '').split(/\s+/)];
  return process.env['NODE_USE_ENV_PROXY'] === '1' || flags.includes('--use-env-proxy');
}

/**
 * The variable a proxy is read from, as undici reads one: of each name in
 * turn, the lower-case variable where it is set, else the upper-case one,
 * passing on to the next name where that is empty.
 */
function proxyVariable(...names: string[]): string | undefined {
  const env = process.env;
  for (const name of names) {
    const lower = name.toLowerCase();
    const variable = env[lower] !== undefined ? lower : name;
    if ((env[variable] ?? '') !== '') {
      return variable;
    }
  }
  return undefined;
}

/** The proxy undici's `EnvHttpProxyAgent` sends HTTPS requests to, read as it reads it. */
function envHttpsProxy(): string | undefined {
  const variable = proxyVariable('HTTPS_PROXY', 'HTTP_PROXY');
  return variable === undefined ? undefined : process.env[variable];
}

/** A proxy URL for a message: its scheme, host and port, with any credentials masked. */
export function maskProxyUrl(url: URL): string {
  return `${url.protocol}//${url.username !== '' || url.password !== '' ? '***@' : ''}${url.host}`;
}

/**
 * Whether HTTPS requests go through the proxy Node's environment names. Throws
 * where that proxy is not an HTTP(S) one: Node then takes no other.
 */
export function usesEnvProxy(): boolean {
  if (!nodeUsesEnvProxy()) {
    return false;
  }
  const proxy = envHttpsProxy();
  const scheme = proxy !== undefined && URL.canParse(proxy) ? new URL(proxy).protocol : undefined;
  if (proxy !== undefined && scheme !== 'http:' && scheme !== 'https:') {
    throw new Error(
      `The certificate checks cannot go through the proxy ${scheme === undefined ? 'set' : `"${scheme}//…"`} ` +
        'in HTTPS_PROXY or HTTP_PROXY: with NODE_USE_ENV_PROXY=1 or --use-env-proxy they tunnel only ' +
        'through an http:// or https:// proxy. For a SOCKS proxy, set neither, and the server reads it ' +
        'from HTTPS_PROXY or ALL_PROXY itself',
    );
  }
  return true;
}

/**
 * Whether NO_PROXY sends `hostname` (bracketed where IPv6) and `port` direct,
 * as the `EnvHttpProxyAgent` of undici 7, Node's own included, decides it: an
 * entry covers its subdomains too, with or without a leading `.` or `*.`.
 */
export function bypassesProxy(hostname: string, port: number): boolean {
  const value = process.env['no_proxy'] ?? process.env['NO_PROXY'] ?? '';
  if (value === '*') {
    return true;
  }
  const host = hostname.toLowerCase();
  return value
    .split(/[,\s]/)
    .filter((entry) => entry !== '')
    .some((entry) => {
      const parsed = /^(.+):(\d+)$/.exec(entry);
      const name = (parsed?.[1] ?? entry).replace(/^\*?\./, '').toLowerCase();
      return (parsed === null || Number(parsed[2]) === port) && (host === name || host.endsWith(`.${name}`));
    });
}

/** Whether a config host such as `nas.local:8443` goes through a proxy NO_PROXY does not exempt it from. */
function proxiedHost(host: string): boolean {
  if (!URL.canParse(`https://${host}`)) {
    return false;
  }
  const url = new URL(`https://${host}`);
  return !bypassesProxy(url.hostname, Number(url.port) || 443);
}

const isSocks = (value: string | undefined): value is string => /^socks[0-9a-z]*:/i.test(value?.trim() ?? '');

function parseSocks(variable: string, value: string): EnvSocksProxy {
  const invalid = new Error(`The SOCKS proxy in ${variable} is not a valid proxy URL`);
  if (!URL.canParse(value.trim())) {
    throw invalid;
  }
  const url = new URL(value.trim());
  if (url.protocol !== 'socks5:' && url.protocol !== 'socks5h:') {
    throw new Error(
      `The proxy in ${variable} ("${url.protocol}//…") is not supported: the server goes through a ` +
        'socks5:// or socks5h:// proxy, or an http:// or https:// one with NODE_USE_ENV_PROXY=1',
    );
  }
  let username: string;
  let password: string;
  try {
    [username, password] = [decodeURIComponent(url.username), decodeURIComponent(url.password)];
  } catch {
    throw invalid;
  }
  const bytes = (text: string): number => Buffer.byteLength(text);
  if (url.hostname === '' || (password !== '' && username === '') || bytes(username) > 255 || bytes(password) > 255) {
    throw invalid;
  }
  return {
    variable,
    display: maskProxyUrl(url),
    hostname: url.hostname.replace(/^\[(.*)\]$/, '$1'),
    port: Number(url.port) || 1080,
    ...(username !== '' ? { username, password } : {}),
    remoteDns: url.protocol === 'socks5h:',
  };
}

/**
 * The SOCKS proxy the server goes through itself: the one in HTTPS_PROXY, or
 * where that is unset, ALL_PROXY. Undefined where there is none, or where
 * the one named is not SOCKS. Throws for a SOCKS proxy that is not SOCKS5,
 * and, beside NODE_USE_ENV_PROXY, for a SOCKS proxy where Node would look
 * for its HTTPS proxy, or in ALL_PROXY where Node finds none, since Node
 * takes no SOCKS proxy and would dial directly.
 */
export function socksProxy(): EnvSocksProxy | undefined {
  const env = process.env;
  if (nodeUsesEnvProxy()) {
    const named = proxyVariable('HTTPS_PROXY', 'HTTP_PROXY') ?? proxyVariable('ALL_PROXY');
    if (named !== undefined && isSocks(env[named])) {
      throw new Error(
        `${named} names a SOCKS proxy, which NODE_USE_ENV_PROXY=1 and --use-env-proxy do not take: ` +
          'set neither, and the server goes through the socks5:// or socks5h:// proxy in HTTPS_PROXY or ALL_PROXY itself',
      );
    }
    return undefined;
  }
  const variable = proxyVariable('HTTPS_PROXY', 'ALL_PROXY');
  const value = variable === undefined ? undefined : env[variable];
  return variable !== undefined && isSocks(value) ? parseSocks(variable, value) : undefined;
}

/** An undici connector through the SOCKS proxy, or `direct` for a host NO_PROXY names. */
export function proxiedConnector(
  proxy: SocksProxy,
  tls: ConnectionOptions,
  direct: Connector,
  timeoutMs = CONNECT_TIMEOUT_MS,
): Connector {
  const tunnel = tunnelConnector(proxy, tls, timeoutMs);
  return (options, callback) => {
    const port = Number(options.port) || (options.protocol === 'https:' ? 443 : 80);
    (bypassesProxy(options.hostname, port) ? direct : tunnel)(options, callback);
  };
}

const socksDispatchers = new WeakMap<Dispatcher, EnvSocksProxy>();

/** The SOCKS proxy a dispatcher {@link installSocksProxy} made goes through. */
export function socksProxyOf(dispatcher: Dispatcher): EnvSocksProxy | undefined {
  return socksDispatchers.get(dispatcher);
}

export interface SocksInstall {
  proxy: EnvSocksProxy;
  /** Puts back the dispatcher that was global before. */
  restore(): Promise<void>;
}

/**
 * Where the environment names a SOCKS proxy, makes a dispatcher that goes
 * through it the process's global one; certificates are verified as usual.
 * Refuses a global dispatcher other than Node's own, which it would replace.
 */
export async function installSocksProxy(): Promise<SocksInstall | undefined> {
  const proxy = socksProxy();
  if (proxy === undefined) {
    return undefined;
  }
  const { Agent, buildConnector, getGlobalDispatcher, setGlobalDispatcher } = await import('undici');
  const previous = getGlobalDispatcher();
  if (previous.constructor.name !== 'Agent') {
    throw new Error(
      `The server cannot go through the SOCKS proxy ${proxy.display}: this process's global ` +
        `dispatcher (${previous.constructor.name}) is not Node's own, and would be bypassed`,
    );
  }
  const agent = new Agent({ connect: proxiedConnector(proxy, {}, buildConnector({})) });
  socksDispatchers.set(agent, proxy);
  setGlobalDispatcher(agent);
  return {
    proxy,
    restore: async () => {
      setGlobalDispatcher(previous);
      await agent.destroy();
    },
  };
}

/** The startup line naming the SOCKS proxy and where it came from. */
export function socksNote(proxy: EnvSocksProxy): string {
  const exempt = (process.env['no_proxy'] ?? process.env['NO_PROXY'] ?? '') !== '';
  return (
    `Note: connecting through the SOCKS proxy ${proxy.display}, from ${proxy.variable}` +
    (exempt ? ', except to the hosts NO_PROXY names' : '')
  );
}

/**
 * What stderr says at startup: the SOCKS proxy, and each system that accepts
 * any certificate, with a warning where its connections go through a proxy,
 * whose operator could then read its API key.
 */
export function proxyNotes(systems: readonly PinnedSystem[], socks: EnvSocksProxy | undefined): string[] {
  const envProxy = socks === undefined && usesEnvProxy() ? envHttpsProxy() : undefined;
  const proxy = socks?.display ?? (envProxy !== undefined ? maskProxyUrl(new URL(envProxy)) : undefined);
  const notes = socks === undefined ? [] : [socksNote(socks)];
  for (const system of systems.filter((entry) => entry.allowSelfSigned === true)) {
    notes.push(
      proxy !== undefined && system.hostnames.some(proxiedHost)
        ? `Warning: "${system.name}" accepts any TLS certificate ("allowSelfSigned") and is reached ` +
            `through the proxy ${proxy}, so whoever runs the proxy can read its API key. Pin its ` +
            'certificate with "tlsFingerprint" instead (re-run "truenas-mcp init")'
        : `Note: "${system.name}" accepts any TLS certificate ("allowSelfSigned")`,
    );
  }
  return notes;
}
