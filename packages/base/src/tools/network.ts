import type { CallResponse } from '@truenas/api-client';
import { firstValueFrom } from 'rxjs';
import { Role } from '@/interfaces';
import { ApiSurface, ReadOnlyTool } from '@/catalog/tool';
import {
  booleanOrNull,
  errorText,
  numberOrNull,
  recordOrNull,
  textList,
  textOrNull,
} from '@/tools/common';

/**
 * Networking family: `network_interfaces` for the interfaces (physical, VLAN,
 * bridge and LAGG are all rows of one `interface.query`), and `network_config`
 * for the system-wide settings over them.
 */

function listOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * Megabits per second parsed from the media text (`1000baseT`, `10Gbase-SR`,
 * `2.5GbaseT`, `10Gb/s`), or null. There is no numeric speed field; the
 * spellings vary by driver and are (unconfirmed) against a live system, so the
 * media text is reported beside this. Null is not "no link".
 */
function linkSpeedMbps(media: string | null): number | null {
  if (media === null) return null;
  // Anchored: a later number is a lane count (`10Gbase-SR4`), not a speed.
  const match = /^(\d+(?:\.\d+)?)\s*([gm])?b/i.exec(media);
  if (match === null) return null;
  const magnitude = Number(match[1]);
  const mbps = Math.round(match[2]?.toLowerCase() === 'g' ? magnitude * 1000 : magnitude);
  // The regex bounds the token's shape, not its length, so it can overflow.
  return Number.isFinite(mbps) && mbps > 0 ? mbps : null;
}

interface AddressRow {
  type: string | null;
  address: string | null;
  netmask: string | number | null;
}

/**
 * The addresses on the interface, from `state.aliases` rather than the
 * configured top-level `aliases`: a DHCP interface has none configured. Null
 * where no list was read, which is not an interface with no address.
 */
function addresses(state: Record<string, unknown> | null): AddressRow[] | null {
  const aliases = state?.['aliases'];
  if (!Array.isArray(aliases)) return null;
  return aliases.map((entry) => {
    const alias = recordOrNull(entry);
    const netmask = alias?.['netmask'];
    return {
      type: textOrNull(alias?.['type']),
      address: textOrNull(alias?.['address']),
      // A prefix length or a dotted mask depending on platform; passed through.
      netmask:
        typeof netmask === 'number' && Number.isFinite(netmask) ? netmask : textOrNull(netmask),
    };
  });
}

interface MemberRow {
  name: string | null;
  link_state: string | null;
  flags: string[] | null;
}

/**
 * Member names from `bridge_members` and `lag_ports` joined, or null where
 * neither is a list. Joined rather than first-present because (unconfirmed) a
 * LAGG may carry an empty `bridge_members` beside its `lag_ports`; an
 * interface is never both kinds, so nothing is double-counted.
 */
function memberNames(row: Record<string, unknown>): string[] | null {
  // An explicit predicate: `Array.isArray` alone narrows to `any[]`.
  const named = [row['bridge_members'], row['lag_ports']].filter(
    (list): list is unknown[] => Array.isArray(list),
  );
  if (named.length === 0) return null;
  return named.flat().flatMap((name) => {
    const text = textOrNull(name);
    return text === null ? [] : [text];
  });
}

/**
 * The aggregate's own flags per member, from `state.ports`. A different fact
 * from the member's link: a LACP member can be up and still carry no traffic.
 */
function portFlags(state: Record<string, unknown> | null): Map<string, string[]> {
  const flags = new Map<string, string[]>();
  for (const entry of listOf(state?.['ports'])) {
    const port = recordOrNull(entry);
    const name = textOrNull(port?.['name']);
    if (name === null) continue;
    flags.set(name, listOf(port?.['flags']).filter((flag) => typeof flag === 'string'));
  }
  return flags;
}

/**
 * Each member with the link state from its OWN row in the same response, and
 * the aggregate's flags for it. A null link state (no row, or no state on it)
 * is never a member that is down.
 */
function members(
  row: Record<string, unknown>,
  state: Record<string, unknown> | null,
  linkStates: Map<string, string | null>,
): MemberRow[] | null {
  const named = memberNames(row);
  if (named === null) return null;
  const flags = portFlags(state);
  return named.map((name) => ({
    name,
    link_state: linkStates.get(name) ?? null,
    // Null: no port entry for this member; []: an entry with no flags.
    flags: flags.get(name) ?? null,
  }));
}

export const networkInterfaces: ReadOnlyTool = {
  name: 'network_interfaces',
  description:
    'Every network interface on the system, whether each one has a link, and ' +
    'how the VLANs, bridges and link aggregations over them are built. `name` ' +
    'is the interface as the system names it — `eno1`, `bond0`, `vlan10` — and ' +
    'is what every other field naming an interface refers to. `type` is ' +
    '`PHYSICAL` (a real port), `VLAN`, `BRIDGE`, `LINK_AGGREGATION` (a LAGG or ' +
    'bond), or `UNKNOWN`; it is null where the system reported none. ' +
    '`link_state` is whether the interface currently has a link: ' +
    '`LINK_STATE_UP` has one, `LINK_STATE_DOWN` does not, and null means the ' +
    'system reported no state, WHICH IS NOT THE SAME AS DOWN. `link_media` is ' +
    'the media the link negotiated, as text — the form varies by platform and ' +
    'driver, and it is where duplex appears when the system reports one — and ' +
    'is null where the system named no media. `link_speed_mbps` is the speed ' +
    'read out of that text, in megabits per second, so 1000 is a gigabit link ' +
    'and 10000 a ten-gigabit one. IT IS NULL WHENEVER NO SPEED COULD BE READ ' +
    'FROM THE MEDIA TEXT, which includes an interface reporting `autoselect` ' +
    'or nothing at all, and it IS NOT EVIDENCE OF A DOWN LINK — `link_state` ' +
    'is the only field that says that, and `link_media` is what the speed was ' +
    'read from, so a null speed beside media text is this tool failing to ' +
    'parse it rather than the system failing to report it. A link that ' +
    'renegotiated below the port it sits on is visible here and nowhere else. ' +
    '`mtu` is the MTU CURRENTLY IN EFFECT rather than the configured value, ' +
    'null where the system reported none. `addresses` are the addresses the ' +
    'interface is actually carrying, not the ones configured on it, so an ' +
    'interface addressed by DHCP lists them here; each has a `type` — `INET` ' +
    'for IPv4, `INET6` for IPv6, `LINK` for the hardware address — an ' +
    '`address`, and a `netmask` that is a prefix length or a dotted mask ' +
    'depending on the platform, passed through as the system sent it. An ' +
    'empty list is an interface carrying no address, and NULL IS AN INTERFACE ' +
    'WHOSE ADDRESSES COULD NOT BE READ — the system reported no state for it, ' +
    'or no address list within that state — WHICH IS NOT THE SAME THING. Any ' +
    'of the three fields within an entry ' +
    'is null where the system reported no value for it. `vlan_parent` and ' +
    '`vlan_tag` are the interface a VLAN sits on and the tag it carries, and ' +
    'ARE BOTH NULL ON EVERY INTERFACE THAT IS NOT A VLAN, which `type` is what ' +
    'identifies. `members` are the interfaces a bridge or a link aggregation ' +
    'is built from. ON A `PHYSICAL` OR `VLAN` INTERFACE IT IS EITHER NULL OR ' +
    'AN EMPTY LIST, depending on whether the system sent member fields at all ' +
    'for a row that aggregates nothing, and NEITHER IS A FAILURE: an interface ' +
    'of those types is built from no other interface, and the two readings ' +
    'carry no distinction there. ON A `BRIDGE` OR `LINK_AGGREGATION` THEY DO: ' +
    'an empty list means the aggregate currently has no members, and null ' +
    'means its member list could not be read — `type` is what says which of ' +
    'the two readings applies. Each member carries its ' +
    'own `name`, the `link_state` FROM THAT MEMBER\'S OWN ENTRY in this same ' +
    'result — null where no entry for it was returned OR where that entry ' +
    'reported no link state, so a null there is a member whose link CANNOT BE ' +
    'STATED and is never a member that is down — and `flags`, which ' +
    'is what the aggregate itself says about that port and is a DIFFERENT FACT ' +
    'from the link: a member can have a link and still not be carrying ' +
    'traffic, which is what a degraded LAGG looks like. `flags` is null where ' +
    'the aggregate reported no entry for that member, and an empty list where ' +
    'it reported one with no flags. So a single failed port inside an ' +
    'otherwise-up bond is found by reading the members of a ' +
    '`LINK_AGGREGATION` whose own `link_state` is `LINK_STATE_UP`. This tool ' +
    'reports interfaces as they are; it does not create, change or delete an ' +
    'interface, VLAN, bridge or aggregation, and it does not report the ' +
    "system's hostname, gateway, DNS servers or routes. NO field beyond those " +
    'named here is returned, whatever else a later TrueNAS release adds to an ' +
    'interface record.',
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    const interfaces = await firstValueFrom(system.client.api.query('interface.query'));

    // Built first so a member resolves whether its row comes before or after the aggregate's.
    const linkStates = new Map<string, string | null>();
    for (const row of interfaces) {
      const name = textOrNull(row['name']);
      if (name === null) continue;
      linkStates.set(name, textOrNull(recordOrNull(row['state'])?.['link_state']));
    }

    return interfaces.map((row) => {
      const state = recordOrNull(row['state']);
      const media = textOrNull(state?.['active_media_subtype']);
      const type = textOrNull(row['type']);
      return {
        name: textOrNull(row['name']),
        type,
        link_state: textOrNull(state?.['link_state']),
        link_media: media,
        link_speed_mbps: linkSpeedMbps(media),
        // The state's MTU: the top-level one is null on an interface left at the default.
        mtu: numberOrNull(state?.['mtu']),
        addresses: addresses(state),
        vlan_parent: textOrNull(row['vlan_parent_interface']),
        vlan_tag: numberOrNull(row['vlan_tag']),
        // Read on every row, so an aggregate with an unexpected `type` still reports members.
        members: members(row, state, linkStates),
      };
    });
  },
};

/*
 * `network_config` compares what is CONFIGURED (`network.configuration.config`)
 * with what is IN EFFECT (`network.general.summary`): DHCP gives values in
 * effect with nothing configured. Only the configuration read can fail the
 * tool; the others go to `failures`.
 *
 * `interface.has_pending_changes` covers only the interface staging area
 * (`interface.create/update/delete` until `interface.checkin`), not the
 * settings reported here, which apply on update. It is reported because rolling
 * an interface change back moves the `in_effect` side.
 */

interface ConfigFailure {
  source: 'effective_values' | 'static_routes' | 'changes_pending';
  error: string;
}

interface Attempt<T> {
  value: T | null;
  failure: ConfigFailure | null;
}

/** A supporting read, its failure caught and named. A thunk, so a synchronous throw is caught too. */
async function attempt<T>(
  source: ConfigFailure['source'],
  read: () => Promise<T>,
): Promise<Attempt<T>> {
  try {
    return { value: await read(), failure: null };
  } catch (reason) {
    return { value: null, failure: { source, error: errorText(reason) } };
  }
}

type ValueSource = 'STATIC' | 'AUTOMATIC';

interface EffectiveValues {
  default_routes: string[] | null;
  nameservers: string[] | null;
}

/**
 * The in-effect side, null where unread. Null must stay distinct from empty, or
 * every configured server would report as not in use.
 */
function effectiveValues(summary: unknown): EffectiveValues {
  const record = recordOrNull(summary);
  return {
    default_routes: textList(record?.['default_routes']),
    nameservers: textList(record?.['nameservers']),
  };
}

interface GatewayReport {
  configured: string | null;
  in_effect: string | null;
  source: ValueSource | null;
}

/**
 * One family's default gateway. The summary's routes carry no family, so they
 * are split on `:` (only IPv6 has one); the first match wins. `STATIC` whenever
 * one is configured, `AUTOMATIC` only where one is in effect and none is.
 */
function gatewayReport(
  configured: string | null,
  routes: string[] | null,
  ipv6: boolean,
): GatewayReport {
  const inEffect = routes?.find((route) => route.includes(':') === ipv6) ?? null;
  return {
    configured,
    in_effect: inEffect,
    source: configured !== null ? 'STATIC' : inEffect !== null ? 'AUTOMATIC' : null,
  };
}

/**
 * Typed off the call rather than the generated entity, whose name can change
 * on regeneration. Fields are still read through guards.
 */
type NetworkConfiguration = CallResponse<ApiSurface, 'network.configuration.config'>;

interface NameserverReport {
  address: string;
  source: ValueSource;
  in_effect: boolean | null;
}

/**
 * Servers in effect first, in the system's resolution order, then configured
 * ones not in use. `in_effect` is null, never false, where the effective list
 * was unread.
 */
function nameserverReports(
  config: NetworkConfiguration,
  effective: string[] | null,
): NameserverReport[] {
  // Any slot may be empty while a later one is set.
  const configured = (['nameserver1', 'nameserver2', 'nameserver3'] as const).flatMap((key) => {
    const address = textOrNull(config[key]);
    return address === null ? [] : [address];
  });
  const isConfigured = new Set(configured);
  const seen = new Set<string>();
  const rows: NameserverReport[] = [];
  for (const address of effective ?? []) {
    if (seen.has(address)) continue;
    seen.add(address);
    rows.push({
      address,
      source: isConfigured.has(address) ? 'STATIC' : 'AUTOMATIC',
      in_effect: true,
    });
  }
  for (const address of configured) {
    if (seen.has(address)) continue;
    seen.add(address);
    rows.push({ address, source: 'STATIC', in_effect: effective === null ? null : false });
  }
  return rows;
}

interface StaticRouteRow {
  destination: string | null;
  gateway: string | null;
}

/** Null where the read failed or answered something that is not a list. */
function staticRouteRows(routes: unknown): StaticRouteRow[] | null {
  if (!Array.isArray(routes)) return null;
  return routes.map((entry) => {
    const route = recordOrNull(entry);
    return {
      destination: textOrNull(route?.['destination']),
      gateway: textOrNull(route?.['gateway']),
    };
  });
}

/**
 * The answering node's hostname. `hostname` is node A's on both HA nodes;
 * `hostname_local` resolves the node but is added by an extend rather than
 * stored, so a release without it falls back to `hostname`.
 */
export function localHostname(config: NetworkConfiguration): string | null {
  return textOrNull(config['hostname_local']) ?? textOrNull(config['hostname']);
}

export const networkConfig: ReadOnlyTool = {
  name: 'network_config',
  description:
    "This system's network settings: hostname, DNS servers, default gateways " +
    'and the routes configured by hand. These are the settings OVER the ' +
    'interfaces; `network_interfaces` is what reports the interfaces ' +
    'themselves, their links and their addresses, and neither tool reports ' +
    'the other. `changes_pending` is whether this system has an INTERFACE ' +
    'CHANGE THAT HAS NOT BEEN COMMITTED — a change to an interface, an alias, ' +
    'a bridge, a VLAN or a link aggregation, WHICH IS WHAT `network_interfaces` ' +
    'REPORTS AND NOT WHAT THIS TOOL DOES. True means one is pending: it has ' +
    'NOT been permanently applied, and ONCE IT IS APPLIED IT REVERTS ON ITS ' +
    "OWN unless it is confirmed within the system's rollback window. IT SAYS " +
    'NOTHING ABOUT WHETHER THE HOSTNAME, DOMAIN, DNS SERVERS, CONFIGURED ' +
    'GATEWAYS OR STATIC ROUTES REPORTED HERE ARE COMMITTED — those are not ' +
    'staged behind a commit, so a true MUST NOT be read as making them ' +
    'provisional. What a pending interface change can move is the `in_effect` ' +
    'side of this result, since rolling one back changes which default route ' +
    'and nameservers the system is using. False means no interface change is ' +
    'pending. NULL MEANS THE COMMIT STATE ' +
    'COULD NOT BE READ — either the read did not complete, in which case ' +
    '`failures` names `changes_pending`, or it completed and answered ' +
    'something other than a yes/no, in which case it does not; A NULL IS ' +
    'NEVER "none pending" either way. It answers for the SYSTEM, and does not ' +
    'say WHICH INTERFACE a pending change is on, WHAT the change is, WHETHER ' +
    'it has been applied yet, or HOW LONG is left before it reverts. ' +
    'Wherever the system can say both, a value is reported from ' +
    'BOTH SIDES: what is CONFIGURED on this system, and what is IN EFFECT ' +
    'right now. The two differ in both directions — a system addressed by ' +
    'DHCP has a gateway and nameservers in effect with nothing configured, ' +
    'and a system whose configuration has not been applied has a configured ' +
    'value that nothing is using. `source` is what states which: `STATIC` ' +
    'means the value IS CONFIGURED HERE, and `AUTOMATIC` means it is in ' +
    'effect WITHOUT being configured here — DHCP on IPv4, and DHCPv6 or a ' +
    'router advertisement on IPv6, WHICH THIS TOOL CANNOT TELL APART and so ' +
    'does not name. `hostname` and `domain` are the configured hostname and ' +
    'DNS domain of this system, each null where it reported none. WHERE THE ' +
    'SYSTEM REPORTS A PER-NODE HOSTNAME, `hostname` is the node ANSWERING ' +
    'THIS CALL, so on an HA pair the same tool run against each node reports a ' +
    'different name. WHERE IT REPORTS NONE the pair-wide configured hostname ' +
    'is reported instead, WHICH ON AN HA PAIR IS THE SAME NAME ON BOTH NODES ' +
    'and so may not be the answering one; that is every single-node system, ' +
    'where the two are the same value anyway, and any release that does not ' +
    'resolve a per-node hostname. THIS TOOL DOES NOT SAY WHICH OF THE TWO IT ' +
    'REPORTED. The hostname of the HA PEER and the hostname of the HA VIRTUAL ' +
    'ADDRESS are not reported here at all. `search_domains` are the additional ' +
    'domains appended when a bare ' +
    'name is resolved: an empty list is a system with none, and NULL IS A ' +
    'SYSTEM THAT REPORTED NO LIST AT ALL. `ipv4_gateway` and `ipv6_gateway` ' +
    'each carry `configured`, the gateway set on this system and null where ' +
    'none is; `in_effect`, the default route of that family the system ' +
    'reports as currently in use, WHICH IS NULL BOTH WHERE THERE IS NONE AND ' +
    'WHERE THE EFFECTIVE SIDE COULD NOT BE READ; and `source`. A `source` of ' +
    'null means no gateway of that family is configured here and none was ' +
    'seen in effect, so on a system whose effective side could not be read it ' +
    'says only that none is configured. `nameservers` lists every DNS server this ' +
    'system is using or has been given, THOSE IN USE FIRST AND IN THE ORDER ' +
    'THE SYSTEM TRIES THEM, followed by any configured server that is not in ' +
    'use. Each carries its `address`, its `source`, and `in_effect`: true ' +
    'where the system is actually using it, false where it is configured and ' +
    'NOT in use, and NULL WHERE THE EFFECTIVE LIST COULD NOT BE READ — a null ' +
    'is never "not in use". An empty list is a system with no DNS server ' +
    'configured and none in effect. `static_routes` are the routes configured ' +
    'by hand, each with its `destination` and `gateway`; the interface and ' +
    'default routes the kernel derives on its own ARE NOT ROUTES CONFIGURED ' +
    'BY HAND and are not listed here, so an empty list means no static route ' +
    'is configured rather than that the system has no routes. NULL IS A ' +
    'LISTING THAT COULD NOT BE READ. `failures` names each read that did not ' +
    'complete, with the reason the system gave; it is empty where every read ' +
    'completed, SO IT DOES NOT NAME A READ THAT COMPLETED AND ANSWERED A ' +
    'SHAPE THIS TOOL COULD NOT READ — that shows as the nulls described ' +
    'above instead. A FIELD IT NAMES AS UNREADABLE MUST NOT BE READ AS ' +
    'ABSENT — when it names `effective_values`, every `in_effect` is null and ' +
    'no value can be reported as `AUTOMATIC`, so a `STATIC` gateway or ' +
    'nameserver is still correct there while the absence of one is not ' +
    'evidence of anything, and when it names `changes_pending`, nothing can ' +
    'be said about whether an interface change is waiting to be committed. ' +
    'This tool reports settings as they are: it does ' +
    'not change any network setting, and IT DOES NOT TEST whether a name ' +
    'resolves, a gateway answers or a host is reachable — a nameserver ' +
    'reported here is one the system is configured to use, not one confirmed ' +
    'to be working. NO field beyond those named here is returned, whatever ' +
    'else a later TrueNAS release adds to the network configuration.',
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    // Only the configuration may fail the tool; the other three qualify it.
    const [config, summary, routes, pending] = await Promise.all([
      firstValueFrom(system.client.api.call('network.configuration.config')),
      attempt('effective_values', () =>
        firstValueFrom(system.client.api.call('network.general.summary')),
      ),
      attempt('static_routes', () => firstValueFrom(system.client.api.query('staticroute.query'))),
      attempt('changes_pending', () =>
        firstValueFrom(system.client.api.call('interface.has_pending_changes')),
      ),
    ]);

    const effective = effectiveValues(summary.value);
    const failures: ConfigFailure[] = [];
    if (summary.failure !== null) failures.push(summary.failure);
    if (routes.failure !== null) failures.push(routes.failure);
    if (pending.failure !== null) failures.push(pending.failure);

    return {
      changes_pending: booleanOrNull(pending.value),
      hostname: localHostname(config),
      domain: textOrNull(config['domain']),
      search_domains: textList(config['domains']),
      ipv4_gateway: gatewayReport(textOrNull(config['ipv4gateway']), effective.default_routes, false),
      ipv6_gateway: gatewayReport(textOrNull(config['ipv6gateway']), effective.default_routes, true),
      nameservers: nameserverReports(config, effective.nameservers),
      static_routes: staticRouteRows(routes.value),
      failures,
    };
  },
};
