import { firstValueFrom } from 'rxjs';
import { Role } from '@/interfaces';
import { ReadOnlyTool, SystemHandle } from '@/catalog/tool';
// The composites here call other tools' handlers, never the API, so they report
// what those tools report.
import { directoryServicesStatus } from '@/tools/accounts';
import { certificatesList } from '@/tools/certificates';
import { booleanOrNull, errorText, numberOrNull, plural, textOrNull, notAList } from '@/tools/common';
import { HEALTH_SECTIONS, systemHealthReport } from '@/tools/reporting';
import { sharesList } from '@/tools/shares';
import { auditLogQuery, updateStatus } from '@/tools/system';

/** Fleet family: a system as one part of something larger — its HA pair, and the fleet. */

/**
 * The status of a system with no HA peer. (unconfirmed) `failover.status` is
 * typed a bare string. Only this exact word skips the pair reads, so an
 * unexpected status is treated as a pair and checked.
 */
const SINGLE = 'SINGLE';

interface NodeAttempt {
  value: string | null;
  error: string | null;
}

/** Caught: the failover answer does not depend on knowing which node answered. */
async function readNode(system: SystemHandle): Promise<NodeAttempt> {
  try {
    const node = await firstValueFrom(system.client.api.call('failover.node'));
    return { value: textOrNull(node), error: null };
  } catch (reason) {
    return { value: null, error: errorText(reason) };
  }
}

interface ReasonsAttempt {
  value: string[] | null;
  /**
   * Every reason named, readable or not; null where the read failed. Failover
   * is decided on this, not `value.length`: an unreadable reason is still a
   * reason.
   */
  count: number | null;
  error: string | null;
}

const NOT_A_LIST = notAList('reasons');

async function readDisabledReasons(system: SystemHandle): Promise<ReasonsAttempt> {
  let answer: unknown;
  try {
    answer = await firstValueFrom(system.client.api.call('failover.disabled.reasons'));
  } catch (reason) {
    return { value: null, count: null, error: errorText(reason) };
  }
  // Null, never empty: empty is the claim that nothing is in the way.
  if (!Array.isArray(answer)) return { value: null, count: null, error: NOT_A_LIST };
  const readable: string[] = [];
  for (const entry of answer) {
    const reason = textOrNull(entry);
    if (reason !== null) readable.push(reason);
  }
  const unreadable = answer.length - readable.length;
  return {
    value: readable,
    count: answer.length,
    error:
      unreadable === 0
        ? null
        : `the system named ${answer.length} reasons and ${unreadable} could not be read`,
  };
}

export const haStatus: ReadOnlyTool = {
  name: 'ha_status',
  description:
    'Whether this TrueNAS system is one node of a high-availability pair, which ' +
    'node it is, and whether a failover would work right now. `ha_configured` ' +
    'is the marker to read first: FALSE MEANS THIS IS A SINGLE-NODE SYSTEM, ' +
    'which is the ordinary case and IS NOT A FAULT OR A DEGRADED PAIR — it has ' +
    'no second node to fail over to and was never meant to have one. It is ' +
    'true where the system reports any state other than `SINGLE`, and null ' +
    'where the system reported no state at all, which settles nothing either ' +
    'way. `status` is ' +
    "the system's own HA state verbatim — `SINGLE` on a system that is not " +
    'part of a pair, and `MASTER` (this node is the active one), `BACKUP` ' +
    '(this node is the standby), `ELECTING` or `IMPORTING` (a failover is in ' +
    'progress) on one that is; a state a later TrueNAS release adds is passed ' +
    'through as the system spelled it. `node` is which node of the pair ' +
    'answered this call, such as `A` or `B`. `failover_possible` is whether ' +
    'the pair could fail over right now: true when the system named nothing ' +
    'standing in the way, false when it named something, and NULL WHEN NOTHING ' +
    'WAS ESTABLISHED — either this is a single-node system, where the question ' +
    'does not apply, or the check could not be read. NULL IS NEVER "FAILOVER ' +
    'WORKS". `failover_disabled_reasons` lists every reason the system gives, ' +
    'in its own words — `NO_VOLUME`, `NO_VIP`, `NO_SYSTEM_READY`, `NO_PONG`, ' +
    '`NO_FAILOVER`, `NO_LICENSE`, `DISAGREE_VIP`, `MISMATCH_DISKS` and the ' +
    'like, passed through as the system spelled them. It is an empty list when ' +
    'the system named none, and null WHERE IT WAS NOT READ AT ALL — which is ' +
    'the case on a single-node system, where it is not asked for, and where the ' +
    'read failed. `node_error` and `reasons_error` name what the system said ' +
    'when a read failed, and `node` and `failover_disabled_reasons` are null ' +
    'while the matching error is non-null BECAUSE THEY COULD NOT BE READ, not ' +
    'because the system has no node or nothing in the way; `node` null with ' +
    '`node_error` null is a pair that answered the read with no node. ' +
    '`reasons_error` is ' +
    'also set, with the list still returned, where the system named a reason ' +
    'this tool could not read: the list is then shorter than what the system ' +
    'gave, and `failover_possible` is still false, because a reason that could ' +
    'not be read is still a reason. ON A SINGLE-NODE SYSTEM `node`, ' +
    '`failover_possible`, `failover_disabled_reasons`, `node_error` and ' +
    '`reasons_error` ARE ALL NULL BECAUSE NONE OF THEM WAS READ — a system ' +
    'with no pair has no node identity, no failover and nothing standing in the ' +
    'way of one. This tool only reports. IT DOES NOT INITIATE A FAILOVER, ' +
    'switch which node is active, or change anything about the pair.',
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    // The one read that may fail the tool: every other field qualifies it.
    const status = textOrNull(await firstValueFrom(system.client.api.call('failover.status')));

    // No pair shown: the pair reads are not made, so a single-node system is
    // never reported with reasons it cannot fail over.
    if (status === null || status === SINGLE) {
      return {
        status,
        ha_configured: status === null ? null : false,
        node: null,
        failover_possible: null,
        failover_disabled_reasons: null,
        node_error: null,
        reasons_error: null,
      };
    }

    const [node, reasons] = await Promise.all([readNode(system), readDisabledReasons(system)]);
    return {
      status,
      ha_configured: true,
      node: node.value,
      failover_possible: reasons.count === null ? null : reasons.count === 0,
      failover_disabled_reasons: reasons.value,
      node_error: node.error,
      reasons_error: reasons.error,
    };
  },
};

/*
 * `fleet_compliance_report`: five sections, each one composed tool, none able to
 * fail the report. No verdict: compliance is judged against a standard this
 * catalog has not been given. `auditing.recording` is named for the evidence
 * (entries in the trail), not the setting, since an empty trail is not
 * auditing off; `audit_config` reads the setting and is not folded in.
 */

/** Cap on the two detail lists only; counts and `unreadable` cover everything. */
const MAX_LISTED = 10;

/** Fixed rather than an argument, so reports compare across systems. */
const EXPIRY_HORIZON_DAYS = 30;

type SectionName = 'auditing' | 'certificates' | 'directory_service' | 'shares' | 'updates';

interface SectionRead<T> {
  value: T | null;
  unavailable: string | null;
}

/**
 * One composed tool's result, its failure caught into `unavailable`. A thunk,
 * so a synchronous throw is caught (`shares_list` raises when neither protocol
 * reads), and `shape` runs inside the same `try`, so a list reader given a
 * non-list throws into the catch. The record readers (`directoryRead`,
 * `updateRead`) do not throw on a wrong container; they answer all nulls, which
 * their `unreadable` entries then name.
 */
async function section<T>(
  read: () => Promise<unknown>,
  shape: (answer: unknown) => T,
): Promise<SectionRead<T>> {
  try {
    return { value: shape(await read()), unavailable: null };
  } catch (reason) {
    return { value: null, unavailable: errorText(reason) };
  }
}

interface AuditRead {
  entries_seen: number;
  by_service: { service: string | null; count: number }[];
  window_start: string | null;
  truncated: boolean | null;
}

/** Counts per trail only; the entries name people and are not carried. */
function auditRead(answer: unknown): AuditRead {
  const row = answer as Record<string, unknown>;
  // `.map` throws on a non-list rather than reading it as an empty trail.
  const services = (row['entries'] as Record<string, unknown>[]).map((entry) =>
    textOrNull(entry['service']),
  );
  const counts = new Map<string | null, number>();
  for (const service of services) counts.set(service, (counts.get(service) ?? 0) + 1);
  return {
    entries_seen: services.length,
    by_service: [...counts.entries()]
      .map(([service, count]) => ({ service, count }))
      // Busiest first, then by name, so the order is stable across reads.
      .sort((a, b) => b.count - a.count || (a.service ?? '').localeCompare(b.service ?? '')),
    window_start: textOrNull(row['since']),
    truncated: booleanOrNull(row['truncated']),
  };
}

/**
 * True only where the trail held an entry; null otherwise, never false, since
 * an untouched system looks the same as one not auditing. This catalog's own
 * calls land in the `MIDDLEWARE` trail, so true there is nearly self-fulfilling.
 */
function recordingFrom(read: AuditRead | null): boolean | null {
  if (read === null || read.entries_seen === 0) return null;
  return true;
}

interface CertificateEntry {
  name: string | null;
  common_name: string | null;
  not_after: string | null;
  days_until_expiry: number | null;
  expired: boolean | null;
}

interface CertificateRead {
  reported: number;
  expired: number;
  expiring_soon: number;
  expiry_unknown: number;
  /** Every certificate not comfortably valid, worst first. */
  notable: CertificateEntry[];
}

/**
 * The system's own `expired` verdict wins over the day count, which can
 * disagree with it; otherwise a certificate the system calls expired could be
 * counted valid. An unreadable expiry is `unknown`, never valid.
 */
function certificateState(
  days: number | null,
  expired: boolean | null,
): 'expired' | 'expiring_soon' | 'unknown' | 'valid' {
  if (expired === true) return 'expired';
  if (days === null) return 'unknown';
  if (days < 0) return 'expired';
  return days <= EXPIRY_HORIZON_DAYS ? 'expiring_soon' : 'valid';
}

/**
 * Expired, then unknown, then expiring soon, so the cap keeps the worst.
 * Ranked off {@link certificateState} so the order cannot disagree with the counts.
 */
function certificateRank(entry: CertificateEntry): number {
  const state = certificateState(entry.days_until_expiry, entry.expired);
  if (state === 'expired') return 0;
  return state === 'unknown' ? 1 : 2;
}

function certificateRead(answer: unknown): CertificateRead {
  const rows = (answer as Record<string, unknown>[]).map((row) => ({
    name: textOrNull(row['name']),
    common_name: textOrNull(row['common_name']),
    not_after: textOrNull(row['not_after']),
    days_until_expiry: numberOrNull(row['days_until_expiry']),
    // Reported beside the day count, not reconciled with it.
    expired: booleanOrNull(row['expired']),
  }));
  const read: CertificateRead = {
    reported: rows.length,
    expired: 0,
    expiring_soon: 0,
    expiry_unknown: 0,
    notable: [],
  };
  for (const row of rows) {
    const state = certificateState(row.days_until_expiry, row.expired);
    if (state === 'valid') continue;
    if (state === 'expired') read.expired += 1;
    else if (state === 'expiring_soon') read.expiring_soon += 1;
    else read.expiry_unknown += 1;
    read.notable.push(row);
  }
  // Stable, so equal ranks keep the system's order.
  read.notable.sort((a, b) => certificateRank(a) - certificateRank(b));
  return read;
}

interface DirectoryRead {
  service_type: string | null;
  status: string | null;
  status_message: string | null;
  enabled: boolean | null;
  domain: string | null;
  server_urls: string[] | null;
  server_urls_partial: boolean;
  kerberos_realm: string | null;
  credential_type: string | null;
  config_error: string | null;
}

/**
 * `partial` separates a list refused for an unreadable entry (a hole) from
 * AD and IPA, which carry no list at all (an answer); both have a null `value`.
 */
interface ServerUrlsRead {
  value: string[] | null;
  partial: boolean;
}

/** Whole or not at all: a list missing an entry names different servers. */
function serverUrls(value: unknown): ServerUrlsRead {
  if (!Array.isArray(value)) return { value: null, partial: false };
  const urls = value.filter((url): url is string => typeof url === 'string' && url.length > 0);
  if (urls.length === value.length) return { value: urls, partial: false };
  return { value: null, partial: true };
}

/** No credential arrives here: the composed tool reports only `credential_type`. */
function directoryRead(answer: unknown): DirectoryRead {
  const row = answer as Record<string, unknown>;
  const urls = serverUrls(row['server_urls']);
  return {
    service_type: textOrNull(row['service_type']),
    status: textOrNull(row['status']),
    status_message: textOrNull(row['status_message']),
    enabled: booleanOrNull(row['enabled']),
    domain: textOrNull(row['domain']),
    server_urls: urls.value,
    server_urls_partial: urls.partial,
    kerberos_realm: textOrNull(row['kerberos_realm']),
    credential_type: textOrNull(row['credential_type']),
    config_error: textOrNull(row['config_error']),
  };
}

interface ShareEntry {
  protocol: string | null;
  id: number | null;
  name: string | null;
  path: string | null;
  enabled: boolean | null;
}

interface ShareFailure {
  protocol: string | null;
  error: string;
}

interface ShareRead {
  reported: number;
  enabled: number;
  disabled: number;
  enablement_unknown: number;
  by_protocol: { protocol: string | null; count: number }[];
  ordered: ShareEntry[];
  failures: ShareFailure[];
}

/** On, then unknown, then off, so the cap keeps what is exposed. */
function exposureRank(enabled: boolean | null): number {
  if (enabled === true) return 0;
  return enabled === null ? 1 : 2;
}

function shareRead(answer: unknown): ShareRead {
  const row = answer as Record<string, unknown>;
  const entries = (row['shares'] as Record<string, unknown>[]).map((share) => ({
    protocol: textOrNull(share['protocol']),
    id: numberOrNull(share['id']),
    name: textOrNull(share['name']),
    path: textOrNull(share['path']),
    enabled: booleanOrNull(share['enabled']),
  }));
  const read: ShareRead = {
    reported: entries.length,
    enabled: 0,
    disabled: 0,
    enablement_unknown: 0,
    by_protocol: [],
    ordered: [...entries].sort((a, b) => exposureRank(a.enabled) - exposureRank(b.enabled)),
    // `errorText` is never empty, so a silent failure still reads as one.
    failures: (row['failures'] as Record<string, unknown>[]).map((failure) => ({
      protocol: textOrNull(failure['protocol']),
      error: errorText(failure['error']),
    })),
  };
  const counts = new Map<string | null, number>();
  for (const entry of entries) {
    if (entry.enabled === true) read.enabled += 1;
    else if (entry.enabled === false) read.disabled += 1;
    else read.enablement_unknown += 1;
    counts.set(entry.protocol, (counts.get(entry.protocol) ?? 0) + 1);
  }
  read.by_protocol = [...counts.entries()]
    .map(([protocol, count]) => ({ protocol, count }))
    .sort((a, b) => (a.protocol ?? '').localeCompare(b.protocol ?? ''));
  return read;
}

interface UpdateRead {
  update_available: boolean | null;
  current_version: string | null;
  new_version: string | null;
  train: string | null;
  check_error: string | null;
  version_error: string | null;
}

function updateRead(answer: unknown): UpdateRead {
  const row = answer as Record<string, unknown>;
  return {
    update_available: booleanOrNull(row['update_available']),
    current_version: textOrNull(row['current_version']),
    new_version: textOrNull(row['new_version']),
    train: textOrNull(row['train']),
    check_error: textOrNull(row['check_error']),
    version_error: textOrNull(row['version_error']),
  };
}

/** `system` is on every entry so lines collected across a fleet stay attributable. */
interface Unreadable {
  system: string;
  section: SectionName;
  detail: string;
}

function sectionUnreadable(name: SectionName, unavailable: string, system: string): Unreadable {
  return {
    system,
    section: name,
    detail: `the ${name} section could not be read, so nothing in it is established: ${unavailable}`,
  };
}

function auditUnreadable(read: AuditRead, system: string): Unreadable[] {
  if (read.entries_seen > 0) return [];
  return [
    {
      system,
      section: 'auditing',
      detail:
        'the audit trail was read and held no entry inside the window, so whether this system ' +
        'records one is not established: a system nobody touched looks the same here as one ' +
        'that is not auditing at all',
    },
  ];
}

function certificateUnreadable(read: CertificateRead, system: string): Unreadable[] {
  if (read.expiry_unknown === 0) return [];
  return [
    {
      system,
      section: 'certificates',
      detail: `${plural(
        read.expiry_unknown,
        'certificate',
      )} reported no expiry date this report could read, so whether each is still valid is not established`,
    },
  ];
}

/**
 * Names a null `status` or `enabled` too, so an empty `unreadable` still means
 * every fact was read. A null `service_type` is not named: it means none is
 * configured.
 */
function directoryUnreadable(read: DirectoryRead, system: string): Unreadable[] {
  const facts: Unreadable[] = [];
  if (read.config_error !== null) {
    facts.push({
      system,
      section: 'directory_service',
      detail: `the directory service configuration could not be read, so what this system is joined to is not established: ${read.config_error}`,
    });
  }
  if (read.status === null) {
    facts.push({
      system,
      section: 'directory_service',
      detail:
        'the system reported no state for its directory service, so whether the join works is ' +
        'not established — which is not the same as a join that works',
    });
  }
  // A failed configuration read is already named above.
  if (read.config_error === null && read.enabled === null) {
    facts.push({
      system,
      section: 'directory_service',
      detail:
        'the directory service configuration was read and did not say whether the service is ' +
        'switched on, so that is not established — which is not the same as switched off',
    });
  }
  if (read.server_urls_partial) {
    facts.push({
      system,
      section: 'directory_service',
      detail:
        'the system named a list of directory servers holding an entry this report could not ' +
        'read, so which servers it binds to is not established — the readable part of it is ' +
        'not reported, because a partial list names a different set of servers',
    });
  }
  return facts;
}

const UNNAMED_PROTOCOL = 'a protocol the system did not name';

/** One entry per protocol not listed, and one for shares whose switch did not read. */
function shareUnreadable(read: ShareRead, system: string): Unreadable[] {
  const facts: Unreadable[] = read.failures.map((failure) => ({
    system,
    section: 'shares' as const,
    detail: `no ${
      failure.protocol ?? UNNAMED_PROTOCOL
    } share could be listed, so what this system exposes over it is not established: ${failure.error}`,
  }));
  if (read.enablement_unknown > 0) {
    facts.push({
      system,
      section: 'shares',
      detail: `${plural(
        read.enablement_unknown,
        'share',
      )} reported no switch this report could read, so whether each is exposed is not established`,
    });
  }
  return facts;
}

/** The update check and the version read fail independently, so each is its own entry. */
function updateUnreadable(read: UpdateRead, system: string): Unreadable[] {
  const facts: Unreadable[] = [];
  if (read.update_available === null) {
    facts.push({
      system,
      section: 'updates',
      detail: `the update check did not complete, so whether this system is up to date is not established: ${errorText(
        read.check_error,
      )}`,
    });
  }
  if (read.version_error !== null) {
    facts.push({
      system,
      section: 'updates',
      detail: `the running version could not be read, so what this system is on is not established: ${read.version_error}`,
    });
  }
  // The version read succeeded but named no version.
  if (read.version_error === null && read.current_version === null) {
    facts.push({
      system,
      section: 'updates',
      detail:
        'the system answered the version read without naming a version, so what it is running ' +
        'is not established',
    });
  }
  return facts;
}

/**
 * Its pointers to other tools bear on choosing this one too, so the
 * description restates them.
 */
const COMPLIANCE_RESULT_GUIDANCE =
  '`system` is the system every fact below ' +
  'came from, repeated on each entry of `unreadable` so that lines collected ' +
  'from several systems stay attributable one by one. `unreadable` is every ' +
  'fact this report could NOT establish, each with the `section` it belongs ' +
  'to and a `detail` stating it in words. IT IS NOT A LIST OF FAULTS — it is ' +
  'the list of holes in the report, and A HOLE IS NEVER A PASS: an empty ' +
  '`unreadable` is the narrow claim that every fact below was actually read. ' +
  'Each of the five sections carries `unavailable`: null where it was read, ' +
  'and otherwise the reason it could not be, IN WHICH CASE EVERY OTHER FIELD ' +
  'OF THAT SECTION IS NULL — null there means "not read", never "nothing to ' +
  'report" and never "nothing wrong". THIS TOOL NEVER FAILS BECAUSE ONE ' +
  'SUBSYSTEM DID. ' +
  '`auditing` REPORTS THE TRAIL AND NOT THE SETTING, and the difference ' +
  'matters here more than anywhere else in this report. `recording` is true ' +
  'ONLY where the audit trail was read and held at least one entry, which is ' +
  'proof the system is writing one. IT IS NULL EVERYWHERE ELSE AND NULL IS ' +
  'NEVER "AUDITING IS OFF": a system nobody touched inside the window records ' +
  'nothing and is indistinguishable from a system that is not auditing at ' +
  'all. WHETHER AUDITING IS CONFIGURED ON CANNOT BE ANSWERED BY THIS TOOL — ' +
  'that setting is `audit.config` on the middleware, and `audit_config` is ' +
  'the tool that reads it. CALL IT ON A NULL `recording` rather than reading ' +
  'the null as an answer. TRUE IS ALSO WEAKER THAN IT LOOKS ON THE ' +
  '`MIDDLEWARE` TRAIL: every tool in this catalog reaches the system through ' +
  'the middleware API, so a call this assistant makes lands in the trail this ' +
  'reads, and `MIDDLEWARE` recording is close to self-fulfilling once the ' +
  'assistant has been used inside the window. The trails that carry evidence ' +
  'of activity this assistant did not generate are the other ones. ' +
  '`entries_seen` is how many entries came ' +
  'back inside the window and `by_service` counts them per trail, busiest ' +
  'first, so a trail that IS recording can be named — `MIDDLEWARE`, `SMB`, ' +
  '`SUDO`, `SYSTEM`, or a name a later TrueNAS release adds; `service` is ' +
  'null on entries whose own trail the system did not name, which is one ' +
  'count and not a missing one. A SERVICE MISSING FROM `by_service` IS NEVER ' +
  'EVIDENCE THAT IT IS NOT AUDITED, and what its absence DOES mean depends on ' +
  '`truncated`. `window_start` is the instant the ' +
  'trail was read from — the last 24 hours — and `truncated` says the trail ' +
  'holds more entries in that window than were counted, because the read ' +
  'stops at a fixed bound. WHILE `truncated` IS TRUE, `entries_seen` AND ' +
  'EVERY COUNT IN `by_service` ARE FLOORS, and a service missing from it may ' +
  'simply not have fitted — a busy `MIDDLEWARE` trail can fill the bound on ' +
  'its own and push every `SMB` entry out of the answer. ONLY WHERE ' +
  '`truncated` IS FALSE does a missing service mean it recorded nothing ' +
  'inside the window. Call `audit_log_query` narrowed to one service to ' +
  'settle it either way. NO AUDIT ENTRY ITSELF IS RETURNED: those name people and ' +
  'what they did, which is `audit_log_query`\'s answer and not this one. ' +
  '`certificates` reports expiry. EACH CERTIFICATE IS PLACED BY THE ' +
  'SYSTEM\'S OWN `expired` VERDICT FIRST AND BY THE COMPUTED DAY COUNT ONLY ' +
  'WHERE THE SYSTEM GAVE NO VERDICT OR SAID IT HAS NOT EXPIRED — so a ' +
  'certificate the system calls expired is counted and listed as expired ' +
  'however many days its date appears to leave, because the two can disagree ' +
  'and being silent about one the system itself calls expired is the one ' +
  'answer this section must never give. `reported` is how many certificates ' +
  'the ' +
  'system holds; `expired` how many have already lapsed, `expiring_soon` how ' +
  `many have ${EXPIRY_HORIZON_DAYS} days or fewer left, and ` +
  '`expiry_unknown` how many reported no expiry date this report could read ' +
  '— WHICH IS NOT "DOES NOT EXPIRE", every certificate expires, and those are ' +
  'the ones to look at by hand. The three counts and `reported` are over ' +
  'EVERY certificate. `expiring_within_days` is the horizon `expiring_soon` ' +
  'was counted against, so the count is readable against the window it was ' +
  'taken from; it is fixed rather than an argument, so that one system\'s ' +
  'report can be compared with another\'s. `entries` lists the certificates ' +
  'in those three ' +
  'categories individually and lists no comfortably-valid one, ALREADY-' +
  'EXPIRED ONES FIRST, THEN THOSE WHOSE EXPIRY COULD NOT BE READ, THEN THOSE ' +
  'EXPIRING SOON, so that what survives truncation is the worst of what was ' +
  'found; certificates in the same category keep the order the system listed ' +
  'them in, which is not an ordering by date. Each entry carries its ' +
  '`name`, `common_name`, `not_after` exactly as the system formatted it, ' +
  '`days_until_expiry` — negative where it has already expired, by that many ' +
  'days — and `expired`, WHICH IS THE SYSTEM\'S OWN VERDICT and can disagree ' +
  'with the day count beside it, in which case both are worth reading and ' +
  'neither is corrected here; `expired` is null where the system gave no ' +
  'verdict, WHICH IS NOT "NOT EXPIRED" — the day count beside it is then the ' +
  'only reading there is. NO CERTIFICATE OR PRIVATE KEY MATERIAL IS ' +
  'RETURNED. `directory_service` reports where this system gets its ' +
  'identities. `service_type` is which of Active Directory, IPA or LDAP is ' +
  'configured and NULL MEANS NONE IS, which is the ordinary case and is not a ' +
  'fault; `status` is the live state of the join — `HEALTHY`, `FAULTED`, ' +
  '`JOINING`, `LEAVING` or `DISABLED` — and `status_message` what the system ' +
  'said about it. A NULL `status` IS NOT `HEALTHY`: the system reported no ' +
  'state, and `unreadable` says so. `enabled` is the SETTING rather than the ' +
  'state, and a service can be enabled and `FAULTED` at once; A NULL ' +
  '`enabled` IS NOT `false`, and where it is null with `config_error` null ' +
  'the configuration was read and did not say — again named in `unreadable`. ' +
  '`domain`, `server_urls` and ' +
  '`kerberos_realm` name the directory: `domain` is null for LDAP, which is ' +
  'identified by `server_urls` instead, and `server_urls` is null for Active ' +
  'Directory and IPA. `server_urls` IS REPORTED WHOLE OR NOT AT ALL — a list ' +
  'holding an entry this report could not read is null rather than the ' +
  'readable part of it, since a partial list names a different set of servers ' +
  'from the one the system holds — and `unreadable` says when that happened, ' +
  'so a null there can be told from the Active Directory case where the ' +
  'system carries no such list at all. `credential_type` names HOW the system ' +
  'binds and NEVER ' +
  'WITH WHAT — NO PASSWORD, BIND PASSWORD, KEYTAB OR CERTIFICATE PASSES ' +
  'THROUGH THIS TOOL. `config_error` names what the system said when the ' +
  'configuration read failed, and while it is non-null `enabled`, `domain`, ' +
  '`server_urls`, `kerberos_realm` and `credential_type` are all null BECAUSE ' +
  'THEY COULD NOT BE READ rather than because they are unset — that is a ' +
  'separate read from the status beside it. `shares` reports WHAT IS EXPOSED ' +
  'AND OVER WHICH PROTOCOL, NOT WHO MAY REACH IT. `reported` is how many SMB ' +
  'and NFS shares the system holds, `enabled` how many are switched on, ' +
  '`disabled` how many are off, and `enablement_unknown` how many reported no ' +
  'switch this report could read — counted apart from `disabled` because a ' +
  'share not shown to be off must not be counted as one. `by_protocol` ' +
  'counts them per protocol. `entries` lists them individually, SWITCHED-ON ' +
  'SHARES FIRST so that what survives truncation is what is actually exposed, ' +
  'each with its `protocol`, its `id` — which is unique only WITHIN a ' +
  'protocol — its `name`, ALWAYS null on an NFS export, its `path`, and ' +
  '`enabled`. THE HOST RESTRICTIONS, THE SHARE ACL AND THE FILESYSTEM ACL ARE ' +
  'NOT REPORTED HERE: who may reach one share is `share_access`, called per ' +
  'share, and nothing in this section is evidence that a share is reachable ' +
  'by anyone in particular or by everyone. SMB AND NFS ARE LISTED BY TWO ' +
  'SEPARATE READS AND EITHER CAN FAIL ON ITS OWN, in which case `unavailable` ' +
  'STAYS NULL — the other protocol was read — and every count and entry here ' +
  'is over the protocol that answered. `unreadable` names the one that did ' +
  'not, and while it does, `reported` is a floor rather than a total and a ' +
  'share not appearing is not evidence it does not exist. `unavailable` is ' +
  'set only where NEITHER could be listed. iSCSI and NVMe-oF export block ' +
  'devices rather than filesystem paths and are not counted as shares — see ' +
  '`iscsi_list` and `nvmeof_list`. `updates` reports whether the system is ' +
  'patched. `update_available` is true, false, or NULL WHERE THE CHECK DID ' +
  'NOT COMPLETE, which is not "no update available" — that system may have ' +
  'gone unchecked for months. `current_version` is what it runs now and comes ' +
  'from a SEPARATE read, so it survives a failed check; `new_version` and ' +
  '`train` are null while `update_available` is null, because they come from ' +
  'the status the check did not produce. `check_error` and `version_error` ' +
  'name those two failures independently, and `current_version` null with ' +
  '`version_error` null is a THIRD case — the read worked and named no ' +
  'version — which `unreadable` states rather than leaving as a bare null. ' +
  'EVERY COUNT IS COMPUTED OVER ' +
  'EVERYTHING THE SECTION READ, and only the two lists — ' +
  '`certificates.entries` and `shares.entries` — are capped, at ' +
  `${MAX_LISTED} entries each with a ` +
  '`truncated` flag saying whether anything was left out. So ' +
  'truncation can drop the line describing a certificate or a share and can ' +
  'never drop it from the counts. This tool only reads. It does not change a ' +
  'setting, renew a certificate, join or leave a directory, alter a share, ' +
  'change what is audited, or install an update. NO field beyond those named ' +
  'here is returned, whatever a later TrueNAS release adds to any of the five ' +
  'underlying responses.';

export const fleetComplianceReport: ReadOnlyTool = {
  name: 'fleet_compliance_report',
  description:
    'One call that answers "generate a compliance or audit report" for a ' +
    'TrueNAS system: the configuration facts an auditor asks for, stated per ' +
    'system. Run it across the fleet and each system answers separately. It ' +
    'composes five read-only tools and adds nothing of its own — ' +
    '`audit_log_query` for the audit trail, `certificates_list` for expiry, ' +
    '`directory_services_status` for where identities come from, `shares_list` ' +
    'for what is exposed to the network, and `system_update_status` for ' +
    'whether the system is patched. Each of those reports its subject in far ' +
    'more detail; this reports the part an auditor asks about, and a fact ' +
    'worth following up is the cue to call that tool for the rest. THIS TOOL ' +
    'STATES NO COMPLIANCE VERDICT AND NEVER WILL. It does not say whether a ' +
    'system passes, and there is no field here that scores one: the standard ' +
    'being audited against — the framework, the policy, the customer ' +
    'contract — is not this tool\'s to assert, so it reports the facts and the ' +
    'auditor decides. Any pass/fail reading of this report is the READER\'s ' +
    'judgement and not the system\'s. ' +
    'It cannot say whether auditing is configured on — `audit_config` reads that setting — and returns ' +
    'no audit entry, which is `audit_log_query`\'s answer. Who may reach a share is `share_access`, and ' +
    'iSCSI and NVMe-oF exports are not counted as shares: see `iscsi_list` and `nvmeof_list`. This tool ' +
    'only reads.',
  resultGuidance: COMPLIANCE_RESULT_GUIDANCE,
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler(ctx) {
    const name = ctx.system.name;
    // Each read is caught: no section may fail the report.
    const [auditing, certificates, directory, shares, updates] = await Promise.all([
      section(() => auditLogQuery.handler(ctx, {}), auditRead),
      section(() => certificatesList.handler(ctx, {}), certificateRead),
      section(() => directoryServicesStatus.handler(ctx, {}), directoryRead),
      section(() => sharesList.handler(ctx, {}), shareRead),
      section(() => updateStatus.handler(ctx, {}), updateRead),
    ]);

    const unreadable: Unreadable[] = [
      ...(auditing.unavailable === null
        ? []
        : [sectionUnreadable('auditing', auditing.unavailable, name)]),
      ...(auditing.value === null ? [] : auditUnreadable(auditing.value, name)),
      ...(certificates.unavailable === null
        ? []
        : [sectionUnreadable('certificates', certificates.unavailable, name)]),
      ...(certificates.value === null ? [] : certificateUnreadable(certificates.value, name)),
      ...(directory.unavailable === null
        ? []
        : [sectionUnreadable('directory_service', directory.unavailable, name)]),
      ...(directory.value === null ? [] : directoryUnreadable(directory.value, name)),
      ...(shares.unavailable === null
        ? []
        : [sectionUnreadable('shares', shares.unavailable, name)]),
      ...(shares.value === null ? [] : shareUnreadable(shares.value, name)),
      ...(updates.unavailable === null
        ? []
        : [sectionUnreadable('updates', updates.unavailable, name)]),
      ...(updates.value === null ? [] : updateUnreadable(updates.value, name)),
    ];

    return {
      system: name,
      unreadable,
      auditing: {
        unavailable: auditing.unavailable,
        recording: recordingFrom(auditing.value),
        entries_seen: auditing.value?.entries_seen ?? null,
        by_service: auditing.value?.by_service ?? null,
        window_start: auditing.value?.window_start ?? null,
        truncated: auditing.value?.truncated ?? null,
      },
      certificates: {
        unavailable: certificates.unavailable,
        reported: certificates.value?.reported ?? null,
        expired: certificates.value?.expired ?? null,
        expiring_soon: certificates.value?.expiring_soon ?? null,
        expiry_unknown: certificates.value?.expiry_unknown ?? null,
        expiring_within_days: certificates.value === null ? null : EXPIRY_HORIZON_DAYS,
        entries: certificates.value === null ? null : certificates.value.notable.slice(0, MAX_LISTED),
        truncated: certificates.value === null ? null : certificates.value.notable.length > MAX_LISTED,
      },
      directory_service: {
        unavailable: directory.unavailable,
        service_type: directory.value?.service_type ?? null,
        status: directory.value?.status ?? null,
        status_message: directory.value?.status_message ?? null,
        enabled: directory.value?.enabled ?? null,
        domain: directory.value?.domain ?? null,
        server_urls: directory.value?.server_urls ?? null,
        kerberos_realm: directory.value?.kerberos_realm ?? null,
        credential_type: directory.value?.credential_type ?? null,
        config_error: directory.value?.config_error ?? null,
      },
      shares: {
        unavailable: shares.unavailable,
        reported: shares.value?.reported ?? null,
        enabled: shares.value?.enabled ?? null,
        disabled: shares.value?.disabled ?? null,
        enablement_unknown: shares.value?.enablement_unknown ?? null,
        by_protocol: shares.value?.by_protocol ?? null,
        entries: shares.value === null ? null : shares.value.ordered.slice(0, MAX_LISTED),
        truncated: shares.value === null ? null : shares.value.ordered.length > MAX_LISTED,
      },
      updates: {
        unavailable: updates.unavailable,
        update_available: updates.value?.update_available ?? null,
        current_version: updates.value?.current_version ?? null,
        new_version: updates.value?.new_version ?? null,
        train: updates.value?.train ?? null,
        check_error: updates.value?.check_error ?? null,
        version_error: updates.value?.version_error ?? null,
      },
    };
  },
};

/*
 * `fleet_health_rollup`: one short row per system from `system_health_report`.
 * Single-system like every handler; the executor's fan-out supplies the fleet
 * and reports unreachable systems. It keeps the verdict, counts and worst
 * reasons, drops every section, and re-judges nothing: a second scoring would
 * drift from the composed report.
 */

/** Small, as one row among many. Counts cover every reason, so the cap drops no finding. */
const MAX_REASONS = 3;

/** Worst first; position is the rank. */
const SEVERITIES = ['critical', 'warning', 'unknown'] as const;

/** `UNKNOWN`, and any verdict not listed, answer null: neither fine nor broken is established. */
const ATTENTION = new Map<string | null, boolean>([
  ['CRITICAL', true],
  ['WARNING', true],
  ['OK', false],
]);

interface RollupReason {
  section: string | null;
  severity: string | null;
  detail: string | null;
}

/** -1 for an unranked severity, which sorts it first so the cap cannot hide it. */
function severityRank(severity: unknown): number {
  return (SEVERITIES as readonly unknown[]).indexOf(severity);
}

function countAt(reasons: RollupReason[], severity: string): number {
  return reasons.filter((reason) => reason.severity === severity).length;
}

export const fleetHealthRollup: ReadOnlyTool = {
  name: 'fleet_health_rollup',
  description:
    'One call that answers "which of my TrueNAS systems needs attention": one ' +
    'health verdict per system, with the worst few reasons behind it and ' +
    'nothing else. Run it across the fleet and each system answers separately, ' +
    'as one short row. IT COMPOSES `system_health_report` AND ADDS NOTHING OF ' +
    'ITS OWN — same verdict, same reasons, same thresholds, nothing re-judged ' +
    'here — AND IT DELIBERATELY DROPS EVERY SECTION OF THAT REPORT: no pools, no ' +
    'alerts, no devices, no versions. A ROW NAMING SOMETHING IS THE CUE TO CALL ' +
    '`system_health_report` ON THAT SYSTEM for the detail; that is the round trip ' +
    'this call is avoiding for all the systems that named nothing. `system` is ' +
    'the system this row is about, repeated in the row so that rows collected ' +
    'from several systems stay attributable one by one. A SYSTEM THAT COULD NOT ' +
    'BE REACHED IS NEVER SILENTLY ABSENT AND IS ANSWERED HERE RATHER THAN AS A ' +
    'FAILED CALL: every read beneath it fails, so it comes back as an ordinary ' +
    'row with `verdict` `UNKNOWN`, `needs_attention` null, `sections_unreadable` ' +
    'equal to `sections_total`, and a reason per section naming what the system ' +
    'said. THAT ROW IS NOT A HEALTHY SYSTEM. Separately, the multi-system fan-out ' +
    'labels every row with the system it came from and reports a system whose ' +
    'call could not be run at all as a failed result carrying the error, so no ' +
    'system in the registry is missing from the answer either way. `verdict` is ' +
    '`system_health_report`\'s own verdict ' +
    'passed through verbatim: `CRITICAL` where something is already broken, ' +
    '`WARNING` where something needs attention before it breaks, `UNKNOWN` where ' +
    'nothing bad was found AND SOMETHING COULD NOT BE ESTABLISHED, and `OK` — ' +
    'which is the narrow claim that every section was read and none raised ' +
    'anything. `UNKNOWN` IS NEVER "HEALTHY". `verdict` is null only where that ' +
    'report named no verdict this rollup could read, which is itself not a ' +
    'healthy answer. `needs_attention` IS THE FIELD TO SORT AND FILTER A FLEET ' +
    'ON, so that a system needing work is told from a healthy one by a field ' +
    'rather than by reading prose: true at `CRITICAL` and `WARNING`, FALSE ONLY ' +
    'AT `OK`, and NULL AT `UNKNOWN` AND AT ANY VERDICT THIS ROLLUP DOES NOT ' +
    'RANK. NULL IS NOT FALSE — it is a system whose health was not established, ' +
    'and treating it as healthy is exactly the fail-open the `UNKNOWN` verdict ' +
    'exists to prevent. TO ACT ON EVERYTHING NOT CONFIRMED HEALTHY, READ ' +
    '`needs_attention !== false` RATHER THAN `=== true`. `reason_counts` counts ' +
    'the findings behind the verdict over EVERY reason: `critical` is something ' +
    'already broken, `warning` something to fix before it breaks, and `unknown` a ' +
    'part of the report that could not be established — which is present at every ' +
    'verdict, so a `CRITICAL` row still says which parts of itself are ' +
    'incomplete. `unranked` counts findings at a severity this rollup does not ' +
    'rank; it is 0 against every severity that report states today, and a nonzero ' +
    'value means it has grown one, NOT that those findings were dropped — they ' +
    'are in `reasons_reported` and sort FIRST in `reasons`. `reasons_reported` is ' +
    'how many findings there are in total, and IT IS 0 ONLY WHEN `verdict` IS ' +
    '`OK`. `reasons` names the worst of them individually, WORST FIRST, each with ' +
    'the `severity`, the `section` of `system_health_report` that found it — ' +
    '`pools`, `alerts`, `disks` or `updates` — and the `detail` in words. IT IS ' +
    `CAPPED AT ${MAX_REASONS} ENTRIES, with \`reasons_truncated\` saying whether ` +
    'anything was left out, so this list can drop the line describing a finding ' +
    'and can never drop the finding, which is in the counts either way. ' +
    '`sections_unreadable` is how many of the `sections_total` sections of ' +
    '`system_health_report` could not be read at all on this system. IT IS NOT A ' +
    'COUNT OF FAULTS — it is how much of the report is missing, so a nonzero ' +
    'value means the verdict rests on an incomplete read, and a value equal to ' +
    '`sections_total` is what a system that answered nothing at all looks like. ' +
    'IT IS NOT A ' +
    'COMPLETE MEASURE OF WHAT IS MISSING: a section can be read and still fail to establish ' +
    'what it was asked for, which is a finding at `unknown` rather than an ' +
    'unreadable section, so `reason_counts.unknown` is the field to read for how ' +
    'much of this verdict is holes. This ' +
    'tool only reads. It does not scrub, replace a disk, dismiss an alert, free ' +
    'space or install an update on any system. NO field beyond those named here ' +
    'is returned, whatever a later TrueNAS release adds to the underlying ' +
    'responses.',
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler(ctx) {
    const report = (await systemHealthReport.handler(ctx, {})) as Record<string, unknown>;
    const verdict = textOrNull(report['verdict']);
    // `.map` throws on a non-list, failing this system's result rather than
    // reading as nothing to report.
    const reasons: RollupReason[] = (report['reasons'] as Record<string, unknown>[]).map(
      (reason) => ({
        section: textOrNull(reason['section']),
        severity: textOrNull(reason['severity']),
        detail: textOrNull(reason['detail']),
      }),
    );

    const critical = countAt(reasons, 'critical');
    const warning = countAt(reasons, 'warning');
    const unknown = countAt(reasons, 'unknown');
    // Worst first so the cap keeps the worst; stable within a severity.
    const ordered = [...reasons].sort((a, b) => severityRank(a.severity) - severityRank(b.severity));

    return {
      system: ctx.system.name,
      verdict,
      needs_attention: ATTENTION.get(verdict) ?? null,
      reason_counts: {
        critical,
        warning,
        unknown,
        // By subtraction, so the four counts always sum to `reasons_reported`.
        unranked: reasons.length - critical - warning - unknown,
      },
      reasons_reported: reasons.length,
      reasons: ordered.slice(0, MAX_REASONS),
      reasons_truncated: ordered.length > MAX_REASONS,
      // From the report's own section list, so it cannot fall behind.
      sections_total: HEALTH_SECTIONS.length,
      sections_unreadable: HEALTH_SECTIONS.filter(
        (name) => textOrNull((report[name] as Record<string, unknown>)['unavailable']) !== null,
      ).length,
    };
  },
};
