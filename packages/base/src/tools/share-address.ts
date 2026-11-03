import { firstValueFrom } from 'rxjs';
import { PlanStep, SystemHandle } from '@/catalog/tool';
import { connectedHost, recordOrNull, textOrNull } from '@/tools/common';
import { localHostname } from '@/tools/network';

/**
 * The addresses a computer opens a share on, for `shares_list`,
 * `smb_share_create` and `nfs_share_create` (truenas-mcp#56). Internal like
 * `common.ts`, and not a family.
 *
 * Without them a model makes an address up, and the name it reaches for is
 * the system's name in the registry or in TrueNAS Connect, which no network
 * resolves. So every address here is built from the host this catalog is
 * connected over, as `apps_list` builds a web interface's (truenas-mcp#37), and
 * is null where that host could not be read. Nothing here falls back to the
 * system's name.
 *
 * The NetBIOS name (SMB) or hostname (NFS) the system holds is reported beside
 * the address under `by_name`, never instead of it: it works only where the
 * person's network resolves it.
 *
 * A loopback host (`localhost`, 127.0.0.0/8, `::1`, and 127.0.0.0/8 mapped into
 * IPv6) is the one case where this code can tell the connected host is not the
 * system: the catalog reaches it through a tunnel or proxy on its own machine.
 * The unspecified address names no machine at all. Either way the address is
 * null and `unavailable` says why, rather than an address that looks right and
 * opens nothing. A relay on any other host cannot be told apart here, and the
 * guidance says so.
 */

/** The connected host, or why no address is built from it. */
export interface ShareHost {
  host: string | null;
  unavailable: string | null;
}

/** An SMB share's addresses, as `shares_list` and `smb_share_create` report them. */
export interface SmbAddresses {
  windows: string | null;
  url: string | null;
  unavailable: string | null;
  by_name: { name: string; windows: string; url: string } | null;
}

/** An NFS export's address, as `shares_list` and `nfs_share_create` report it. */
export interface NfsAddresses {
  address: string | null;
  unavailable: string | null;
  by_name: { name: string; address: string } | null;
}

/**
 * A loopback host as `connectedHost` spells one after the URL parse: IPv4 in
 * dotted decimal, IPv6 compressed and lower-case, so `::ffff:127.0.0.1` arrives
 * as `[::ffff:7f00:1]`. A name keeps a trailing dot (`localhost.`), which is
 * dropped before the test.
 */
const LOOPBACK = /^(?:localhost|.+\.localhost|127\.\d+\.\d+\.\d+|\[::1\]|\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\])$/;

/** The unspecified address, which names no machine at all. */
const UNSPECIFIED = new Set(['0.0.0.0', '[::]', '[::ffff:0:0]']);

/** The host to build addresses from, read once per call. */
export async function shareHost(system: SystemHandle): Promise<ShareHost> {
  const host = await connectedHost(system);
  if (host === null) {
    return { host: null, unavailable: 'the host this catalog is connected to the system over could not be read' };
  }
  if (LOOPBACK.test(host.replace(/\.$/, ''))) {
    return {
      host: null,
      unavailable:
        `this catalog reaches the system over ${host}, which is a tunnel or proxy on the computer ` +
        "running the catalog and not the system's own address",
    };
  }
  if (UNSPECIFIED.has(host)) {
    return { host: null, unavailable: `this catalog is connected over ${host}, which names no machine` };
  }
  return { host, unavailable: null };
}

/**
 * The host as a Windows path spells it. A UNC path cannot hold an IPv6
 * literal, so Windows takes it as an `ipv6-literal.net` name with `-` for `:`.
 * No zone reaches here: `connectedHost`'s URL parse refuses one.
 */
function uncHost(host: string): string {
  if (!host.startsWith('[')) return host;
  return `${host.slice(1, -1).replaceAll(':', '-')}.ipv6-literal.net`;
}

function smbPair(host: string, share: string): { windows: string; url: string } {
  return { windows: `\\\\${uncHost(host)}\\${share}`, url: `smb://${host}/${encodeURIComponent(share)}` };
}

/** One SMB share's addresses, from its name as the system reported it. */
export function smbAddresses(share: string | null, host: ShareHost, netbios: string | null): SmbAddresses {
  if (share === null) {
    return { windows: null, url: null, unavailable: 'the system reported no share name', by_name: null };
  }
  const byName = netbios === null ? null : { name: netbios, ...smbPair(netbios, share) };
  if (host.host === null) return { windows: null, url: null, unavailable: host.unavailable, by_name: byName };
  return { ...smbPair(host.host, share), unavailable: null, by_name: byName };
}

/** One NFS export's address, from its path as the system reported it. */
export function nfsAddresses(path: string | null, host: ShareHost, hostname: string | null): NfsAddresses {
  if (path === null || !path.startsWith('/')) {
    return { address: null, unavailable: 'the system reported no path to mount', by_name: null };
  }
  const byName = hostname === null ? null : { name: hostname, address: `${hostname}:${path}` };
  if (host.host === null) return { address: null, unavailable: host.unavailable, by_name: byName };
  return { address: `${host.host}:${path}`, unavailable: null, by_name: byName };
}

/** The system's NetBIOS name, or null where it could not be read. */
export async function netbiosName(system: SystemHandle): Promise<string | null> {
  try {
    return textOrNull(recordOrNull(await firstValueFrom(system.client.api.call('smb.config')))?.['netbiosname']);
  } catch {
    return null;
  }
}

/**
 * The system's hostname, or null where it could not be read. On an HA pair it
 * is `hostname_virtual`, the name that follows a failover; anywhere else it is
 * the node's own, read as `network_config` reads it.
 */
export async function systemHostname(system: SystemHandle): Promise<string | null> {
  try {
    const config = await firstValueFrom(system.client.api.call('network.configuration.config'));
    const held = recordOrNull(config);
    return held === null ? null : (textOrNull(held['hostname_virtual']) ?? localHostname(config));
  } catch {
    return null;
  }
}

/** The create's last step: the name read `execute` makes for `by_name`. */
export function nameReadStep(protocol: 'SMB' | 'NFS'): PlanStep {
  const [method, noun] =
    protocol === 'SMB' ? ['smb.config', 'NetBIOS name'] : ['network.configuration.config', 'hostname'];
  return {
    method,
    params: [],
    description:
      `Read this system's ${noun}, to report the share's address by that name as well as by the ` +
      'host this catalog is connected over. Changes nothing; where it cannot be read the result ' +
      'gives no address by name.',
    summary: `Check the system's ${noun}`,
    kind: 'check',
  };
}

/**
 * How to read `addresses`, delivered with each result that carries one. The
 * opening sentence is the instruction the ticket is about: give these, and
 * never build one.
 */
export const SHARE_ADDRESS_GUIDANCE =
  'WHEN TELLING A PERSON HOW TO OPEN A SHARE, GIVE THEM `addresses` AND NEVER BUILD AN ADDRESS ' +
  "YOURSELF from the system's name in this catalog or in TrueNAS Connect, which their network " +
  'does not know. On an SMB share, `windows` is the path to type in Windows File Explorer ' +
  '(`\\\\host\\share`) and `url` the address for macOS Finder\'s "Connect to Server" or a Linux ' +
  'file manager (`smb://host/share`); on an NFS export, `address` is `host:path` for a mount ' +
  'command. They are built from the host this catalog is connected to the system over, which is ' +
  "how THIS CATALOG reaches the system: a person on another network, or a catalog reaching it " +
  'through a relay or tunnel this tool cannot detect, may need a different host. Each is null ' +
  'where no address could be built, and `unavailable` then says why — the connected host could ' +
  'not be read, it is a tunnel on this computer or names no machine, or the share reported no ' +
  'name or path. ' +
  "`by_name` is the same address built from the system's NetBIOS name (SMB) or hostname (NFS), " +
  "null where the system's name could not be read. IT WORKS ONLY WHERE THE PERSON'S NETWORK " +
  'RESOLVES THAT NAME: offer it as an alternative, never as the only address. An address is not ' +
  'proof the share can be opened: a share switched off, or a stopped service, still refuses it.';
