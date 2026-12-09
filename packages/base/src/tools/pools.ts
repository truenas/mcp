import type { JobParams } from '@truenas/api-client';
import { firstValueFrom } from 'rxjs';
import { Role } from '@/interfaces';
import { ApiSurface, MutatingTool, PlanStep, ReadOnlyTool, ToolContext } from '@/catalog/tool';
import {
  agreement,
  booleanOrNull,
  bytesText,
  envelopeMillis,
  errorText,
  isoOrNull,
  jobReport,
  listText,
  numberOrNull,
  plural,
  recordOrNull,
  sizeText,
  strictTextList,
  textOrNull,
  WATCH_ERROR_GUIDANCE,
  watchJob,
  type WatchedJob,
  requiredId,
} from '@/tools/common';
import { describeSchedule } from '@/tools/schedule';

/** Pool internals: the vdev tree, device states, scrubs and scrub tasks, the
 * resilver window, and pool creation.
 *
 * Topology nodes go through an allowlist: a raw node carries I/O statistics,
 * a GUID and device paths on every node, so a 24-bay system's tree passed
 * through would dwarf every other response in the catalog. Of the statistics
 * only the three error counters are kept.
 */

/**
 * Ordered for a reader, the pool-data roles first. Iterating a fixed list
 * rather than the payload's keys keeps a category a later release adds out of
 * the response.
 */
const VDEV_CATEGORIES = ['data', 'special', 'dedup', 'log', 'cache', 'spare'] as const;

/** The client types every topology category `unknown[]`, so the fields read are restated. */
interface TopologyNode {
  name?: string;
  type?: string;
  status?: string;
  disk?: string | null;
  stats?: unknown;
  children?: TopologyNode[];
}

interface TopologyDevice {
  name: string | null;
  type: string | null;
  status: string | null;
  disk: string | null;
  read_errors: number | null;
  write_errors: number | null;
  checksum_errors: number | null;
  devices: TopologyDevice[];
}

/**
 * A field the middleware did not send, as null: `undefined` serializes to no
 * key, which would drop a field the description promises. On a topology node
 * or scan record absent and null mean the same thing.
 */
const orNull = (value: string | null | undefined): string | null => value ?? null;

function mapNode(node: TopologyNode): TopologyDevice {
  const stats = recordOrNull(node.stats);
  return {
    name: orNull(node.name),
    // A stripe vdev and a mirror member are both type DISK; depth separates them.
    type: orNull(node.type),
    status: orNull(node.status),
    // Also null on a pulled or dead leaf, for which the middleware sends
    // `unavail_disk` instead; that block is dropped, so such a device is
    // located by its position in the tree.
    disk: orNull(node.disk),
    // Null rather than 0 where unread: a zero would say the device is clean.
    read_errors: numberOrNull(stats?.['read_errors']),
    write_errors: numberOrNull(stats?.['write_errors']),
    checksum_errors: numberOrNull(stats?.['checksum_errors']),
    // Nested: a `replacing` vdev holds the outgoing and incoming disks, and
    // flattening would present them as peers of the mirror they sit under.
    devices: (node.children ?? []).map(mapNode),
  };
}

/**
 * A pool's vdevs, each tagged with its category. `pool_create` reports through
 * this too, so the two tools cannot describe one layout differently.
 */
function vdevsOf(topology: unknown) {
  const categories = recordOrNull(topology);
  return VDEV_CATEGORIES.flatMap((category) =>
    // An unimported pool reports `topology: null`, and an older middleware may
    // not carry every category.
    ((categories?.[category] ?? []) as TopologyNode[]).map((vdev) => ({
      category,
      ...mapNode(vdev),
    })),
  );
}

const TOPOLOGY_GUIDANCE =
  '`read_errors`, `write_errors` and `checksum_errors` are the error counters ZFS keeps ' +
  'for each vdev and device, the READ, WRITE and CKSUM columns of `zpool status`, ' +
  'reported as sent and not recomputed. A group vdev (a mirror, a raidz) carries counts ' +
  'of its own, as its line in `zpool status` does. A non-zero `checksum_errors` is a ' +
  'device returning data that does not match its checksum, whatever its `status` says; ' +
  'a non-zero `read_errors` or `write_errors` is I/O the device failed. The counts ' +
  'accumulate from ordinary reads and from scrubs and are cleared by `zpool clear` or a ' +
  'reboot, so they cover the time since then, not the life of the device. ALL ZEROS IS ' +
  'NOT VERIFIED DATA: only blocks read since the counts were cleared can have been ' +
  'counted, so a pool not scrubbed since then can show zeros over blocks never checked, ' +
  'and `storage_scrub_history` says when its last scrub ran. Each count is null where ' +
  'the system sent nothing this tool could read as a number, which is not zero: the ' +
  'count is unknown, not clean.';

export const poolTopology: ReadOnlyTool = {
  name: 'storage_pool_topology',
  description:
    'The vdev layout of each ZFS pool and the state of every device in it. ' +
    'Each vdev carries a `category` naming the role it serves in the pool — ' +
    '`data`, `special`, `dedup`, `log`, `cache` or `spare` — so a cache or ' +
    'spare device is never read as one holding data. `status` is the ZFS ' +
    'state of that vdev or device: ONLINE is healthy, and FAULTED, DEGRADED, ' +
    'OFFLINE, UNAVAIL and REMOVED are the states that make a pool unhealthy, ' +
    'so they are what identifies the device behind a degraded pool. A device ' +
    'in the `spare` category has two states of its own that are not failures: ' +
    'AVAIL is an idle spare standing by, INUSE one that has been swapped in ' +
    'for a failed disk. Any other status on a spare is a failing spare, and is ' +
    'read like any other. `disk` names the physical device, matching `name` in ' +
    '`disks_list`. It is null on a vdev that groups other devices rather than ' +
    'sitting on one, and null again on a device the system can no longer ' +
    'resolve to a disk — one pulled or dead outright, which is what a REMOVED ' +
    'or UNAVAIL status on a leaf usually means. Such a device is still ' +
    'reported, in its place in the tree, and `name` is what ZFS calls that ' +
    'slot; there is simply no disk left to name, so it cannot be matched ' +
    'against `disks_list`. `devices` nests: a mirror lists its ' +
    'members, and a member being replaced lists the outgoing and incoming ' +
    'disks beneath it. Each vdev and device also carries `read_errors`, ' +
    '`write_errors` and `checksum_errors`, the READ, WRITE and CKSUM counts ' +
    '`zpool status` shows: a device can stay ONLINE while returning bad data, ' +
    'and a non-zero `checksum_errors` is what names it. Zero counts are not ' +
    'verified data, because a pool not scrubbed recently can show them over ' +
    'blocks never checked; read `storage_scrub_history` alongside them.',
  resultGuidance: TOPOLOGY_GUIDANCE,
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    const pools = await firstValueFrom(system.client.api.query('pool.query'));
    return pools.map((pool) => ({
      name: pool.name,
      status: pool.status,
      vdevs: vdevsOf(pool.topology),
    }));
  },
};

/**
 * A pool's `scan`: the last scan of either kind. Restated with every field
 * optional, because an older middleware may omit a key the client declares
 * required. The times arrive as `{ $date: <epoch ms> }`, whatever the client
 * declares, and are read through {@link scanTimes}.
 */
interface ScanRecord {
  function?: string;
  state?: string;
  start_time?: unknown;
  end_time?: unknown;
  errors?: number | null;
  pause?: unknown;
}

/**
 * ZFS's state for the last scrub, or `NEVER_SCRUBBED` (readable pool, no
 * scan), or `UNKNOWN` (last scan was a resilver, which overwrote the scrub
 * record, or the pool is not being read). Neither of the last two may read as
 * never scrubbed or as clean. Null is a scrub on record with no state.
 */
function scrubState(
  readable: boolean,
  scan: ScanRecord | null,
  scrub: ScanRecord | null,
): string | null {
  if (!readable) return 'UNKNOWN';
  if (!scan) return 'NEVER_SCRUBBED';
  if (!scrub) return 'UNKNOWN';
  // A paused scrub reports SCANNING with the time it was paused, and stays
  // that way indefinitely. Read as SCANNING it would look like progress.
  if (scrub.state === 'SCANNING' && scrub.pause) return 'PAUSED';
  return orNull(scrub.state);
}

interface ScanTimes {
  started_at: string | null;
  finished_at: string | null;
  duration_seconds: number | null;
}

/**
 * Only the `$date` envelope is read ({@link envelopeMillis}). The duration is
 * null for a running scan or a time that was not read.
 */
function scanTimes(startTime: unknown, endTime: unknown): ScanTimes {
  const started = envelopeMillis(startTime);
  const finished = envelopeMillis(endTime);
  return {
    started_at: isoOrNull(started),
    finished_at: isoOrNull(finished),
    duration_seconds:
      started === null || finished === null ? null : Math.round((finished - started) / 1000),
  };
}

interface ScanProgress {
  percentage: number | null;
  bytes_to_process: number | null;
  bytes_processed: number | null;
  bytes_issued: number | null;
  total_secs_left: number | null;
}

/**
 * The system's percentage, capped at 100. The middleware divides the bytes
 * issued by the total to examine less what was skipped (`_format_scan`,
 * truenas/middleware 247eca4). That total is an estimate ZFS fixes when the
 * scan starts, and the issued count can outgrow it, so a running scan has been
 * sent as 107. Which change to the pool makes it outgrow the total was not
 * established.
 */
function scanPercentage(value: unknown): number | null {
  const percentage = numberOrNull(value);
  return percentage === null ? null : Math.min(percentage, 100);
}

/** A scan's progress counters, as sent but for the capped percentage. Only a running scan's estimate is live; a paused one's would read as an ETA. */
function scanProgressOf(scan: Record<string, unknown> | null, state: string | null): ScanProgress {
  return {
    percentage: scanPercentage(scan?.['percentage']),
    bytes_to_process: numberOrNull(scan?.['bytes_to_process']),
    bytes_processed: numberOrNull(scan?.['bytes_processed']),
    bytes_issued: numberOrNull(scan?.['bytes_issued']),
    total_secs_left: state === 'SCANNING' ? numberOrNull(scan?.['total_secs_left']) : null,
  };
}

interface ScrubReport extends ScanTimes, ScanProgress {
  state: string | null;
  errors: number | null;
}

/**
 * A pool's last scrub. `storage_scrub_history` and `pool_scrub_run` both report
 * through this, so they cannot disagree about a scrub's state.
 */
function scrubReportOf(topology: unknown, scanValue: unknown): ScrubReport {
  // A null `topology` is an unimported pool, whose missing scan is no evidence
  // of no scrub; its scan is dropped so the state and fields agree.
  const readable = Boolean(topology);
  const scan = (readable ? (scanValue as ScanRecord | null | undefined) : null) ?? null;
  // A resilver's fields are never presented as a scrub's.
  const scrub = scan?.function === 'SCRUB' ? scan : null;
  const state = scrubState(readable, scan, scrub);
  return {
    state,
    ...scanTimes(scrub?.start_time, scrub?.end_time),
    errors: scrub?.errors ?? null,
    ...scanProgressOf(recordOrNull(scrub), state),
  };
}

/**
 * What each counter `scanProgressOf` passes through means, as `zpool status`
 * shows it for the same scan. Checked on a running resilver (#203).
 */
const SCAN_COUNTER_MEANINGS =
  "THE COUNTERS KEEP THE MIDDLEWARE'S NAMES, WHICH READ BACKWARDS: `bytes_processed` is the " +
  'TOTAL the scan has to examine (the second figure of `zpool status`\'s "scanned" line), and ' +
  '`bytes_to_process` is the amount SCANNED SO FAR (its first figure), not what remains. ' +
  '`bytes_issued` is the amount issued so far (the first figure of the "issued" line). ' +
  '`percentage` is what has been issued as a share of what is to be issued, from 0 to 100; that ' +
  'total is in no field and is a little less than `bytes_processed`, so `bytes_issued` over ' +
  '`bytes_processed` only approximates it. That total is an estimate fixed when the scan starts, ' +
  "and the system's own figure can pass 100 where the amount issued outgrows it; THIS TOOL CAPS " +
  '`percentage` AT 100, so 100 on a `SCANNING` scan is not a finished one: `state` says when it ' +
  'has ended. `bytes_issued` and `percentage` are the progress: the ' +
  'scanned figure can stay unchanged for minutes while they rise, which is normal and not a ' +
  'stalled scan. ';

/**
 * The account of the progress fields, in `storage_scrub_history`'s guidance and in
 * `pool_scrub_run`'s, which reports its `scrub` in the same fields.
 */
const SCRUB_PROGRESS_GUIDANCE =
  '`percentage`, `bytes_to_process`, `bytes_processed` and `bytes_issued` are the ' +
  "system's progress counters for the scrub, reported as sent and not recomputed, except " +
  'that `percentage` is capped at 100 (below). On a ' +
  '`SCANNING` or `PAUSED` scrub they are how far it has got; on a `FINISHED` or `CANCELED` ' +
  'one they are where it got to, not progress being made. ' +
  SCAN_COUNTER_MEANINGS +
  'Those meanings were checked against `zpool status` on a resilver, which writes the same ' +
  "scan record; on a scrub they are (unconfirmed). `total_secs_left` is the system's " +
  'estimate of the seconds remaining and ' +
  'is reported only while `state` is `SCANNING`; it is null in every other state, a ' +
  '`PAUSED` one included, because a paused scrub is not progressing toward it. Each is ' +
  'null where the system sent nothing this tool could read as a number, which is not ' +
  'zero, and all five are null whenever `state` is `NEVER_SCRUBBED` or `UNKNOWN`.';

export const scrubHistory: ReadOnlyTool = {
  name: 'storage_scrub_history',
  description:
    'The outcome and age of the most recent scrub on each ZFS pool, one entry ' +
    'per pool. A scrub is what reads every block back and checks it against ' +
    'its checksum, so a pool whose last scrub is old or absent is one whose ' +
    'data has not been verified recently, however healthy it reports ' +
    'elsewhere. `state` is one of: `FINISHED`, a scrub that ran to ' +
    'completion; `SCANNING`, one running now; `PAUSED`, one started and ' +
    'paused before it finished, which stays paused until it is resumed; ' +
    '`CANCELED`, one stopped before it completed; `NEVER_SCRUBBED`, a pool ' +
    'the system holds no scan of any kind for; `UNKNOWN`, a pool whose last ' +
    'scrub cannot be read; and null, a scrub the system reported no state ' +
    'for. `UNKNOWN` covers a pool whose most recent scan was a resilver, ' +
    'which replaces the record of the scrub before it and which ' +
    '`pool_resilver_status` reports, and a pool the system ' +
    'reports no layout for — one it is not currently reading, so that no ' +
    'scan record is available. Neither is evidence that the pool has ' +
    'never been scrubbed, and neither is evidence that it is clean. ' +
    '`started_at` and `finished_at` are ISO 8601 times in UTC, each null ' +
    'where the system sent no time this tool could read; `finished_at` is ' +
    'also null for a scrub that has not ended. `duration_seconds` is the ' +
    'difference between the two, null whenever either is. ' +
    '`errors` is the number of errors that scrub found, and is a running ' +
    'count while one is still going. All four are null whenever `state` is ' +
    '`NEVER_SCRUBBED` or `UNKNOWN`, because the record then describes a ' +
    'resilver, or nothing at all, rather than a scrub; a null `state` still ' +
    'carries them, because a scrub is on record either way. Each entry also ' +
    'carries the progress counters (`percentage`, `bytes_to_process`, ' +
    '`bytes_processed`, `bytes_issued`; `bytes_processed` is the total and ' +
    '`bytes_to_process` the amount scanned so far) and `total_secs_left`, the estimated ' +
    'seconds remaining, which is reported only for a running scrub. ' +
    '`pool` matches `name` in `storage_pool_status`.',
  resultGuidance: SCRUB_PROGRESS_GUIDANCE,
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    // Not `pool.scrub.query`, which lists scrub tasks and carries no outcome.
    const pools = await firstValueFrom(system.client.api.query('pool.query'));
    return pools.map((pool) => ({ pool: pool.name, ...scrubReportOf(pool.topology, pool.scan) }));
  },
};

/** What a pool's scan record says about its last resilver, and the record where it is one. */
interface ResilverReading {
  state: string | null;
  resilver: Record<string, unknown> | null;
}

/**
 * The three answers that report no resilver keep the record out, so no field
 * can describe a scrub or an unreadable record as a resilver.
 */
function resilverReading(topology: unknown, scanValue: unknown): ResilverReading {
  // As in `scrubReportOf`: an unimported pool's scan is no evidence either way.
  if (!topology) return { state: 'UNKNOWN', resilver: null };
  if (scanValue === null || scanValue === undefined) {
    return { state: 'NEVER_SCANNED', resilver: null };
  }
  const scan = recordOrNull(scanValue);
  const operation = scan === null ? null : textOrNull(scan['function']);
  if (operation === 'SCRUB') return { state: 'LAST_SCAN_WAS_SCRUB', resilver: null };
  if (scan === null || operation !== 'RESILVER') return { state: 'UNKNOWN', resilver: null };
  const state = textOrNull(scan['state']);
  // Any pause time counts: read as SCANNING, a paused resilver would look like progress.
  if (state === 'SCANNING' && (scan['pause'] ?? null) !== null) {
    return { state: 'PAUSED', resilver: scan };
  }
  return { state, resilver: scan };
}

function resilverReportOf(topology: unknown, scanValue: unknown) {
  const { state, resilver } = resilverReading(topology, scanValue);
  return {
    state,
    ...scanTimes(resilver?.['start_time'], resilver?.['end_time']),
    errors: numberOrNull(resilver?.['errors']),
    ...scanProgressOf(resilver, state),
  };
}

const RESILVER_STATUS_GUIDANCE =
  '`state` is ZFS\'s own word for the resilver on record — `SCANNING` running ' +
  'now, `FINISHED`, `CANCELED`, or any other word the system sent, passed ' +
  'through — except that a resilver reported as scanning with a pause time is ' +
  '`PAUSED`, because it is not progressing. A null `state` is a resilver on ' +
  'record with no state this tool could read, and its other fields still ' +
  'stand. `LAST_SCAN_WAS_SCRUB`, `NEVER_SCANNED` and `UNKNOWN` carry every ' +
  'other field as null: the record then describes a scrub, nothing, or ' +
  'nothing this tool can read. A resilver before a later scrub is not ' +
  'recoverable from this record. ' +
  '`started_at` and `finished_at` are ISO 8601 times in UTC, each null where ' +
  'the system sent no time this tool could read; `finished_at` is also null ' +
  'for a resilver that has not ended. `duration_seconds` is the difference ' +
  'between the two, null whenever either is. `errors` is the ' +
  "scan record's error count for the resilver, a running count while it goes. " +
  '`percentage`, `bytes_to_process`, `bytes_processed` and `bytes_issued` are ' +
  "the system's progress counters, reported as sent and not recomputed, except that " +
  '`percentage` is capped at 100 (below); on a ' +
  '`FINISHED` or `CANCELED` resilver they are where it got to, not progress ' +
  'being made. ' +
  SCAN_COUNTER_MEANINGS +
  'How much a resilver has rewritten (`zpool status`\'s "resilvered") is in no field. ' +
  '`total_secs_left` is the system\'s estimate of the seconds remaining and ' +
  'is reported only while `state` is `SCANNING`; it is null in every other ' +
  'state, a `PAUSED` one included, and null where the system sent no ' +
  'estimate. Each counter is null where the system sent nothing this tool ' +
  'could read as a number, which is not zero.';

export const poolResilverStatus: ReadOnlyTool = {
  name: 'pool_resilver_status',
  description:
    'The state and progress of the most recent resilver on each ZFS pool, ' +
    'one entry per pool. A resilver rebuilds redundancy after a disk is ' +
    'replaced or comes back online, and until it finishes the pool runs with ' +
    'less redundancy than it is configured for. ZFS keeps one scan record per ' +
    'pool, of either kind, so a resilver is reported only while it is the ' +
    "pool's most recent scan: a scrub started after it replaces its record. " +
    '`state` is the resilver\'s: `SCANNING` (running now), `PAUSED`, ' +
    '`FINISHED`, `CANCELED`, or another word the system sent. Three answers ' +
    'report no resilver: `LAST_SCAN_WAS_SCRUB`; `NEVER_SCANNED`, a pool the ' +
    'system holds no scan of either kind for; and `UNKNOWN`, a pool the ' +
    'system reports no layout for (one it is not currently reading) or a scan ' +
    'record this tool cannot read. NONE OF THE THREE MEANS NO RESILVER IS ' +
    'NEEDED, AND NONE MEANS THE POOL IS HEALTHY; NOR DOES `FINISHED`. Whether ' +
    'a pool is degraded is in `storage_pool_status`, and a member being ' +
    'replaced now is visible in `storage_pool_topology`. Each entry also ' +
    'carries the start and end times, the duration, the error count, and the ' +
    'progress counters (`percentage`, `bytes_to_process`, `bytes_processed`, ' +
    '`bytes_issued`; `bytes_processed` is the total and `bytes_to_process` the amount ' +
    'scanned so far) and `total_secs_left`, the estimated seconds remaining, ' +
    'which is reported only for a running resilver. `storage_scrub_history` ' +
    'reports scrubs; its `UNKNOWN` for a pool whose last scan was a resilver ' +
    'is answered here. `pool_resilver_config` is the system-wide priority ' +
    'window, not any pool\'s state. This tool only reads: it does not start, ' +
    'pause or stop a resilver. `pool` matches `name` in `storage_pool_status`.',
  resultGuidance: RESILVER_STATUS_GUIDANCE,
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    const pools = await firstValueFrom(system.client.api.query('pool.query'));
    return pools.map((pool) => ({
      pool: pool.name,
      ...resilverReportOf(pool.topology, pool.scan),
    }));
  },
};

/**
 * The surface states no numbering for `weekday`. Cron (0 and 7 Sunday, 1-6
 * Monday-Saturday) and ISO-8601 (1-7 Monday-Sunday) agree on every value both
 * define, so the numbers are reported as numbers and not named as cron days.
 */
const WEEKDAY_RANGE = { min: 0, max: 7 } as const;

/**
 * All or nothing: a list one day short says the window does not apply that
 * day, which is a claim. An out-of-range entry means the list was misread.
 * An empty list is returned as itself.
 */
function weekdayList(value: unknown): number[] | null {
  if (!Array.isArray(value)) return null;
  const days: number[] = [];
  for (const entry of value) {
    const day = numberOrNull(entry);
    if (
      day === null ||
      !Number.isInteger(day) ||
      day < WEEKDAY_RANGE.min ||
      day > WEEKDAY_RANGE.max
    ) {
      return null;
    }
    days.push(day);
  }
  return days;
}

/**
 * `enabled: false` means the priority window is off, not that resilvering is;
 * the field name is the middleware's, so the description carries the
 * correction. Every field is optional on the declared entry, so each reads
 * null where unreported, distinct from `false` or `[]`. `begin` and `end` are
 * passed through unparsed: the surface states no time format.
 */
export const poolResilverConfig: ReadOnlyTool = {
  name: 'pool_resilver_config',
  description:
    'When ZFS resilvering on this system is given priority over other I/O. A ' +
    'resilver is what rebuilds redundancy after a disk is replaced or comes ' +
    'back, and until it finishes the pool is running without the redundancy ' +
    'it is configured for — so how quickly it finishes is the thing this ' +
    'setting is about. Inside the configured window resilvering is prioritised ' +
    'over other I/O and finishes sooner, at the cost of contending with ' +
    'production work; outside it, the other work is prioritised instead. THIS ' +
    'IS ONE SYSTEM-WIDE SETTING AND NOT A PER-POOL ONE: it governs every ' +
    'resilver on the system, and no field below is about any particular pool. ' +
    '`enabled` is whether that priority window is in force. It is ' +
    'THREE-VALUED — true, false, or null where the system reported no value ' +
    'this tool could read — and A NULL IS NOT A FALSE. `enabled: false` MEANS ' +
    'THE PRIORITY WINDOW IS NOT IN FORCE. IT DOES NOT MEAN RESILVERING IS ' +
    'DISABLED, and it is NOT evidence that a replaced disk will not be rebuilt: ' +
    'a system with the window off still resilvers, at its ordinary priority. ' +
    'Reporting `enabled: false` as "resilvering is off" is the misreading this ' +
    'sentence exists to prevent. ' +
    '`begin` and `end` are the start and end of the window as the system ' +
    'recorded them, passed through exactly as spelled and NOT parsed, ' +
    'converted or compared here. THEY CARRY NO TIMEZONE AND MUST NOT BE READ ' +
    'AS UTC: the strings name a clock time and nothing in them says which zone ' +
    'that clock is in, so the instant either one names is not established by ' +
    'this read. (unconfirmed) They are the system\'s own local time, as every ' +
    'other schedule the catalog reports is, and `system_general_config` is ' +
    'where that `timezone` is reported — the API states the zone for none of ' +
    'them, so confirm it there before converting either value or comparing it ' +
    'against a time from anywhere else. AN `end` EARLIER THAN `begin` IS A ' +
    'WINDOW THAT SPANS MIDNIGHT and is never an empty or a negative one — ' +
    '`begin` 22:00 with `end` 06:00 is eight hours across the night. Each is ' +
    'null where the system reported no value this tool could read; a null is ' +
    'not midnight and is not "no restriction", and a null in one end says ' +
    'nothing about when the other end applies from or to. ' +
    '`weekday` is the days of the week the window applies on, as NUMBERS the ' +
    'system sent and not converted to names here. THE API STATES NO NUMBERING ' +
    'FOR THIS FIELD. What is established is that the two numberings in ' +
    'ordinary use for a day-of-the-week field agree on every value both ' +
    'define: cron numbers Sunday as 0 and again as 7 with 1 Monday through 6 ' +
    'Saturday, ISO-8601 numbers 1 Monday through 7 Sunday and has no 0, so 1 ' +
    'to 7 name the same days under both. That is the same numbering this ' +
    'catalog reads a cron day-of-the-week field under, which ' +
    '`automated_tasks_list` reports as `dow`. Read a number in 0 to 7 as that ' +
    'day and do not go further than the agreement above. ' +
    '`weekday` is null where the system reported no list this tool could read ' +
    '— no such field, a value that is not a list, or a list holding an entry ' +
    'that is not a whole number from 0 to 7 — AND NOTHING HERE SEPARATES THOSE ' +
    'CAUSES. A partial list is never returned, because a list one day shorter ' +
    'would say the window does not apply on that day, which is a claim this ' +
    'read did not establish. AN EMPTY `weekday` IS A DIFFERENT ANSWER and is ' +
    'reported as itself: the system sent a list and it names no day. ' +
    '`enabled: true` BESIDE AN EMPTY `weekday` IS REPORTED AS THAT ' +
    'COMBINATION AND IS NOT RESOLVED. Nothing on this surface says what the ' +
    'system does with a window that names no day, so do not report such a ' +
    'system as one where resilvering is prioritised, and do not report it as ' +
    'one where the window is off. ' +
    'THIS IS THE CONFIGURATION AND NOTHING ELSE. It does NOT establish that a ' +
    'resilver is running, that one ever ran, how far along one is, or how long ' +
    'one took, and no field above is evidence about any of that: ' +
    '`pool_resilver_status` reports each pool\'s last resilver and its ' +
    'progress. A device being replaced right now is visible in ' +
    '`storage_pool_topology`, which lists the outgoing and incoming disks ' +
    'beneath the member being replaced. `storage_scrub_history` reports ' +
    'scrubs, not resilvers. ' +
    'THIS TOOL ONLY READS. It does not change the window, does not start, ' +
    'pause or stop a resilver, and does not replace a disk — ' +
    '`pool.resilver.update` is the mutating counterpart and is not in this ' +
    'catalog. The middleware row id is not reported: there is one such ' +
    'configuration, and an id names nothing outside the middleware. NO field ' +
    'beyond `enabled`, `begin`, `end` and `weekday` is returned, whatever a ' +
    'later TrueNAS release adds to this payload. A configuration that could ' +
    'not be read at all is an error naming what the system said, not a result ' +
    'of nulls.',
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    const config = await firstValueFrom(system.client.api.call('pool.resilver.config'));
    // Fatal rather than nulls: a result of nulls would be indistinguishable
    // from a system with no window configured.
    const settings = recordOrNull(config);
    if (settings === null) {
      throw new Error('pool.resilver.config did not answer with a resilver configuration');
    }
    return {
      enabled: booleanOrNull(settings['enabled']),
      begin: textOrNull(settings['begin']),
      end: textOrNull(settings['end']),
      weekday: weekdayList(settings['weekday']),
    };
  },
};

/**
 * The periodic scrub tasks. `threshold` has no declared unit, so none is put on
 * it. The API's `pool` is the numeric id, reported as `pool_id` because every
 * other tool's `pool` is a name; creation takes the name and resolves it.
 */

/** In crontab order. */
const SCRUB_CRON_FIELDS = ['minute', 'hour', 'dom', 'month', 'dow'] as const;

type ScrubCronField = (typeof SCRUB_CRON_FIELDS)[number];

/** A schedule as these tools send one: all five fields, never fewer. */
type ScrubSchedule = Record<ScrubCronField, string>;

/** A schedule as read off a row: each field a string, or null where none was readable. */
type ScrubScheduleReading = Record<ScrubCronField, string | null>;

interface ScrubTaskRow {
  id: number | null;
  pool_id: number | null;
  pool_name: string | null;
  enabled: boolean | null;
  threshold: number | null;
  description: string | null;
  schedule: ScrubScheduleReading | null;
  schedule_description: string | null;
}

/** Null where `schedule` is not a record, unlike a record missing a field. */
function scrubScheduleOf(value: unknown): ScrubScheduleReading | null {
  const held = recordOrNull(value);
  if (held === null) return null;
  return {
    minute: textOrNull(held['minute']),
    hour: textOrNull(held['hour']),
    dom: textOrNull(held['dom']),
    month: textOrNull(held['month']),
    dow: textOrNull(held['dow']),
  };
}

/**
 * A row that is not a record becomes nulls rather than being dropped: a list
 * one task short says a pool scrubs less often than it does.
 */
function scrubTaskRow(value: unknown): ScrubTaskRow {
  const row = recordOrNull(value) ?? {};
  const schedule = scrubScheduleOf(row['schedule']);
  return {
    id: numberOrNull(row['id']),
    pool_id: numberOrNull(row['pool']),
    pool_name: textOrNull(row['pool_name']),
    enabled: booleanOrNull(row['enabled']),
    threshold: numberOrNull(row['threshold']),
    description: textOrNull(row['description']),
    schedule,
    schedule_description: schedule === null ? null : describeSchedule(schedule),
  };
}

const NOT_READ = '(not readable)';

/** The five fields quoted exactly, with the words where `describeSchedule` has them. */
function scheduleText(schedule: ScrubSchedule | ScrubScheduleReading | null): string {
  if (schedule === null) return `schedule ${NOT_READ}`;
  const fields = SCRUB_CRON_FIELDS.map(
    (name) => `${name} ${schedule[name] === null ? NOT_READ : `"${schedule[name]}"`}`,
  ).join(', ');
  const words = describeSchedule(schedule);
  return `schedule ${fields}${words === null ? '' : ` (${words})`}`;
}

function enabledText(enabled: boolean | null): string {
  return enabled === null ? `enabled ${NOT_READ}` : enabled ? 'enabled' : 'disabled';
}

function thresholdText(threshold: number | null): string {
  return `threshold ${threshold === null ? NOT_READ : threshold}`;
}

function describeScrubTask(task: ScrubTaskRow): string {
  return (
    `id ${task.id ?? NOT_READ} (${enabledText(task.enabled)}, ${scheduleText(task.schedule)}, ` +
    `${thresholdText(task.threshold)}, description ` +
    `${task.description === null ? '(none reported)' : `"${task.description}"`})`
  );
}

const SCRUB_TASK_IDS_FROM = '`pool_scrub_tasks_list`';

/** Shared by all three tools, which all report rows through {@link scrubTaskRow}. */
const SCRUB_TASK_FIELDS =
  'A scrub task row carries `id`, the task\'s own id, which is what ' +
  '`pool_scrub_task_update` takes; `pool_id`, the numeric id the system holds the ' +
  'pool under, which is what the middleware stores and names nothing outside it; ' +
  '`pool_name`, which matches `name` in `storage_pool_status`; `enabled`; ' +
  '`threshold`, as the number the system reported — NO UNIT IS REPORTED FOR IT AND ' +
  'IT IS NOT TO BE CONVERTED; `description`; and `schedule`, the five cron fields ' +
  '`minute`, `hour`, `dom`, `month` and `dow` exactly as stored, read the way cron ' +
  'reads them and the way `automated_tasks_list` reports them (0 and 7 are both ' +
  'Sunday in `dow`); and `schedule_description`, the same schedule in the words the ' +
  'task listings use, null where the schedule is in a shape not rendered in words, ' +
  'which is a limit of this tool and not a task without a schedule. Each is null where the system ' +
  'reported no value this tool could read — a null `enabled` IS NOT `false`, and a ' +
  'null `description` is either none set or one that could not be read, which are ' +
  'not separated. `schedule` is null where the row carried no schedule record at ' +
  'all, and a field inside it is null where the record lacked that field.';

const SCRUB_LIST_GUIDANCE =
  `One row per scrub task on the system. ${SCRUB_TASK_FIELDS} A row the system ` +
  'sent that was not a record is kept as a row of nulls rather than dropped, ' +
  'because dropping it would say a pool has one task fewer than it does. AN EMPTY ' +
  'LIST IS THE SYSTEM REPORTING NO SCRUB TASKS AT ALL — every data pool on it is ' +
  'then not scrubbed on a schedule by a task — and is never what a failed read ' +
  'returns: a read that failed, or that answered with anything other than a list, ' +
  'is an error. A POOL WITH NO ROW HERE IS NOT SCRUBBED ON A SCHEDULE BY ANY TASK, ' +
  'and a pool whose every row is `enabled: false` is not either; that is the ' +
  'finding, not a gap — UNLESS A ROW WITH A NULL `pool_name` IS PRESENT, which is ' +
  'a task whose pool could not be named and may be that pool\'s (its `pool_id`, ' +
  'where readable, names nothing another tool reports), so the finding is then ' +
  'not established for any pool. Every row is reported ' +
  'whichever pool it names; whether the system allows more than one task on a ' +
  'pool is (unconfirmed). (unconfirmed) TrueNAS ' +
  'uses `threshold` to skip a scheduled scrub when the pool was scrubbed recently ' +
  'enough, so a schedule firing does not by itself mean a scrub ran — ' +
  '`storage_scrub_history` reports when the last one actually did.';

export const poolScrubTasksList: ReadOnlyTool = {
  name: 'pool_scrub_tasks_list',
  description:
    'The periodic scrub tasks on this system: which pool each one scrubs, on ' +
    'what schedule, with what threshold, and whether it is enabled. This is ' +
    'when the next scrub is ARRANGED to run; `storage_scrub_history` is when ' +
    'the last one DID, and the two answer different questions. The `id` ' +
    'reported here is what `pool_scrub_task_update` takes, and ' +
    '`pool_scrub_task_create` adds a task. This reads `pool.scrub.query`, which ' +
    'covers the data pools; the boot pool\'s scrub interval is a different ' +
    'setting this catalog does not read. THIS TOOL ONLY READS: it does not start ' +
    'a scrub now, which `pool_scrub_run` does, and does not delete a task, which ' +
    'nothing in this catalog does.',
  resultGuidance: SCRUB_LIST_GUIDANCE,
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    const rows: unknown = await firstValueFrom(system.client.api.query('pool.scrub.query'));
    // Fatal rather than `[]`: an empty list is the finding that no pool is
    // scrubbed on a schedule, and a malformed answer established nothing.
    if (!Array.isArray(rows)) {
      throw new Error('pool.scrub.query did not answer with a list of scrub tasks');
    }
    return rows.map(scrubTaskRow);
  },
};

/**
 * All five fields are required: whether the middleware fills a partial
 * schedule with defaults or merges it with the stored one is not established,
 * and either way the caller gets a schedule nobody showed them.
 */
function parseScrubSchedule(raw: unknown): ScrubSchedule {
  const given = recordOrNull(raw);
  if (given === null) {
    throw new Error('"schedule" must be an object');
  }
  const unknownKeys = Object.keys(given).filter(
    (key) => !(SCRUB_CRON_FIELDS as readonly string[]).includes(key),
  );
  if (unknownKeys.length > 0) {
    throw new Error(
      `"schedule" takes only ${SCRUB_CRON_FIELDS.join(', ')} — not ${unknownKeys.join(', ')}`,
    );
  }
  const schedule: Partial<ScrubSchedule> = {};
  for (const name of SCRUB_CRON_FIELDS) {
    const value = given[name];
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error(
        `"schedule.${name}" is required and must be a non-empty string — all five cron ` +
          'fields are sent together, because what the system does with a missing one is ' +
          'not established',
      );
    }
    schedule[name] = value;
  }
  return schedule as ScrubSchedule;
}

/** Any finite number, since no unit or range is declared. */
function parseThreshold(raw: unknown): number {
  if (numberOrNull(raw) === null) {
    throw new Error('"threshold" must be a number');
  }
  return raw as number;
}

/** Strict: coercing `"false"` would enable a task asked to be off. */
function parseEnabled(raw: unknown): boolean {
  if (typeof raw !== 'boolean') {
    throw new Error('"enabled" must be a boolean');
  }
  return raw;
}

function parseDescription(raw: unknown): string {
  if (textOrNull(raw) === null) {
    throw new Error('"description" must be a non-empty string');
  }
  return raw as string;
}

interface ScrubTaskFields {
  schedule?: ScrubSchedule;
  threshold?: number;
  enabled?: boolean;
  description?: string;
}

/**
 * An absent field is left out entirely: the object is both what is sent and
 * what the confirmation key is computed over.
 */
function parseScrubFields(args: Record<string, unknown>): ScrubTaskFields {
  const fields: ScrubTaskFields = {};
  if (args['schedule'] !== undefined) fields.schedule = parseScrubSchedule(args['schedule']);
  if (args['threshold'] !== undefined) fields.threshold = parseThreshold(args['threshold']);
  if (args['enabled'] !== undefined) fields.enabled = parseEnabled(args['enabled']);
  if (args['description'] !== undefined) fields.description = parseDescription(args['description']);
  return fields;
}

/** Only the keys a request sent are compared, so an unasked field cannot unconfirm a call. */
type ScrubComparable = Record<string, string | number | boolean | null>;

function comparableOfRow(row: ScrubTaskRow): ScrubComparable {
  return {
    ...(row.schedule ?? { minute: null, hour: null, dom: null, month: null, dow: null }),
    threshold: row.threshold,
    enabled: row.enabled,
    description: row.description,
  };
}

function comparableOfFields(fields: ScrubTaskFields): ScrubComparable {
  return {
    ...(fields.schedule ?? {}),
    ...(fields.threshold === undefined ? {} : { threshold: fields.threshold }),
    ...(fields.enabled === undefined ? {} : { enabled: fields.enabled }),
    ...(fields.description === undefined ? {} : { description: fields.description }),
  };
}

function fieldsText(fields: ScrubTaskFields): string[] {
  return [
    ...(fields.schedule === undefined ? [] : [scheduleText(fields.schedule)]),
    ...(fields.threshold === undefined ? [] : [thresholdText(fields.threshold)]),
    ...(fields.enabled === undefined ? [] : [enabledText(fields.enabled)]),
    ...(fields.description === undefined ? [] : [`description "${fields.description}"`]),
  ];
}

const SCHEDULE_SCHEMA = {
  type: 'object',
  description:
    'When the scrub task runs, as the five cron fields. All five are required ' +
    'and are sent together; no other key is accepted.',
  properties: {
    minute: { type: 'string', description: 'Cron minute field, e.g. "0".' },
    hour: { type: 'string', description: 'Cron hour field, e.g. "0" or "*".' },
    dom: { type: 'string', description: 'Cron day-of-month field, e.g. "*" or "1".' },
    month: { type: 'string', description: 'Cron month field, e.g. "*".' },
    dow: {
      type: 'string',
      description: 'Cron day-of-week field, e.g. "*" or "0"; 0 and 7 are both Sunday.',
    },
  },
  required: [...SCRUB_CRON_FIELDS],
  additionalProperties: false,
};

const THRESHOLD_SCHEMA = {
  type: 'number',
  description:
    'Passed to the system as given. NO UNIT IS REPORTED FOR THIS FIELD and none ' +
    'is applied here, so do not convert a value into it.',
};

/** What a read step's params are when `execute` dispatches `api.query(method, filters)`: `[filters, {}]`. */
function queryParams(filters: unknown): unknown {
  return [filters, {}];
}

interface ResolvedPool {
  name: string;
  id: number;
}

/**
 * Matched on the response by name, never by row count: an unrecognised filter
 * is dropped, and the first row of a filter that did not apply is another pool.
 */
function poolRowNamed(rows: unknown, name: string): Record<string, unknown> | null {
  const match = (Array.isArray(rows) ? rows : [])
    .map((row) => recordOrNull(row))
    .find((row) => row !== null && textOrNull(row['name']) === name);
  return match ?? null;
}

async function readPoolNamed(ctx: ToolContext, name: string): Promise<Record<string, unknown>> {
  const rows: unknown = await firstValueFrom(
    ctx.system.client.api.query('pool.query', [['name', '=', name]]),
  );
  const match = poolRowNamed(rows, name);
  if (match === null) {
    throw new Error(
      `No pool named "${name}" on this system — \`storage_pool_status\` lists the data ` +
        'pools by name, and the boot pool is not one of them',
    );
  }
  return match;
}

/** A pool with no readable id is refused: creating a task needs the id. */
async function resolvePool(ctx: ToolContext, name: string): Promise<ResolvedPool> {
  const match = await readPoolNamed(ctx, name);
  const id = numberOrNull(match['id']);
  if (id === null) {
    throw new Error(`Pool "${name}" is listed with no id this tool could read, so no task can name it`);
  }
  return { name, id };
}

const SECOND_TASK_UNCONFIRMED =
  'Whether the system accepts a second scrub task on one pool is (unconfirmed); if it ' +
  'refuses, nothing is created and `pool_scrub_task_update` changes the task that is there.';

/**
 * The tasks the pool already has. Plan-time only, so not a step, and its
 * failure is stated rather than failing the plan. Whether a second task on one
 * pool is accepted is not established, so it is neither refused nor promised.
 * A row whose pool could not be read is counted, since leaving it out says
 * "this pool has no task".
 */
async function existingTasksSentence(ctx: ToolContext, pool: ResolvedPool): Promise<string> {
  let rows: unknown;
  try {
    rows = await firstValueFrom(ctx.system.client.api.query('pool.scrub.query', [['pool', '=', pool.id]]));
  } catch (reason) {
    return (
      `Whether pool "${pool.name}" already has a scrub task could not be read ` +
      `(pool.scrub.query failed: ${errorText(reason)}). ${SECOND_TASK_UNCONFIRMED}`
    );
  }
  if (!Array.isArray(rows)) {
    return (
      `Whether pool "${pool.name}" already has a scrub task could not be read ` +
      `(pool.scrub.query did not answer with a list). ${SECOND_TASK_UNCONFIRMED}`
    );
  }
  const tasks = rows.map(scrubTaskRow);
  const own = tasks.filter((task) => task.pool_id === pool.id);
  const unattributed = tasks.filter((task) => task.pool_id === null).length;
  const extra =
    unattributed > 0
      ? ` ${plural(unattributed, 'further task')} named no pool this tool could read, and may be on this one.`
      : '';
  if (own.length === 0) {
    return `Pool "${pool.name}" has no scrub task now.${extra}`;
  }
  return (
    `Pool "${pool.name}" already has ${plural(own.length, 'scrub task')}: ` +
    `${own.map(describeScrubTask).join('; ')}. This asks for another beside ` +
    `${own.length === 1 ? 'it' : 'them'}, and whether that is what was meant is the ` +
    `approver's call. ${SECOND_TASK_UNCONFIRMED}${extra}`
  );
}

interface ScrubCreate {
  pool: string;
  fields: Required<Pick<ScrubTaskFields, 'schedule' | 'threshold' | 'enabled'>> &
    Pick<ScrubTaskFields, 'description'>;
}

function parseScrubCreate(args: Record<string, unknown>): ScrubCreate {
  const pool = textOrNull(args['pool']);
  if (pool === null) {
    throw new Error('"pool" is required and must be a pool name');
  }
  for (const required of ['schedule', 'threshold', 'enabled']) {
    if (args[required] === undefined) throw new Error(`"${required}" is required`);
  }
  const fields = parseScrubFields(args) as ScrubCreate['fields'];
  return { pool, fields };
}

const SCRUB_CREATE_GUIDANCE =
  '`pool` is the name asked for and `pool_id` the id it resolved to when the ' +
  'call was made. `requested` is exactly what was sent besides the pool. `task` ' +
  'is the created task read back off the response the create itself answered ' +
  `with — never copied from the request — or null where that response was not a ` +
  `record. ${SCRUB_TASK_FIELDS} Its \`id\` is what \`pool_scrub_task_update\` ` +
  'takes. `confirmed` is whether `task` holds the pool and every value sent: ' +
  'true is the system reporting back what was asked for; FALSE IS NOT A SUCCESS — ' +
  'the call did not reject and at least one value was stored as something else, ' +
  'compared as the strings were spelled, so a cron field the system stored under ' +
  'a different spelling reads as false; and null is a response in which some ' +
  'value sent could not be read back and none read back as different, under ' +
  'which nothing here establishes what the task holds. A null `task` means ' +
  'nothing here establishes that a task was created, and is not evidence that ' +
  'none was — `pool_scrub_tasks_list` shows what the system now holds.';

export const poolScrubTaskCreate: MutatingTool = {
  name: 'pool_scrub_task_create',
  description:
    'Creates one periodic scrub task for a named data pool on this TrueNAS ' +
    'system. Two-phase: called without a confirmation_token it returns a plan ' +
    'for user approval; called with one it creates the task. A scrub reads ' +
    'every block of the pool and checks it, and destroys nothing. `pool` is the ' +
    'pool\'s NAME, as `storage_pool_status` reports it, and is resolved to the ' +
    'id the system stores; a name no data pool has fails the plan, naming it, ' +
    'and the boot pool is not covered. `schedule` takes ALL FIVE cron fields — ' +
    '`minute`, `hour`, `dom`, `month`, `dow`, as cron spells them — and refuses ' +
    'a schedule missing any of them, because what the system would do with a ' +
    'missing one is not established. `threshold` is required and is passed ' +
    'through as given: NO UNIT IS REPORTED FOR IT AND NONE IS APPLIED HERE. ' +
    '(unconfirmed) TrueNAS uses it to skip a scheduled scrub when the pool was ' +
    'scrubbed recently enough. `enabled` is required; `description` is ' +
    'optional. THE PLAN NAMES EVERY SCRUB TASK THE POOL ALREADY HAS, or says it ' +
    'has none, or that this could not be read. WHETHER THE SYSTEM ACCEPTS A ' +
    'SECOND TASK ON ONE POOL IS (unconfirmed): where the pool already has one, ' +
    '`pool_scrub_task_update` changing that task may be what was wanted, and a ' +
    'refused create creates nothing. The pool is ' +
    'looked up by name again when the task is created, and nothing is created ' +
    'if no pool of that name is listed then. `destructiveness` is `reversible`, ' +
    'but NO TOOL IN THIS CATALOG DELETES A SCRUB TASK: undoing this means ' +
    'disabling the task with `pool_scrub_task_update`, or deleting it outside ' +
    'this catalog.',
  resultGuidance: SCRUB_CREATE_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      pool: {
        type: 'string',
        description: 'The data pool\'s name, as `storage_pool_status` reports it.',
      },
      schedule: SCHEDULE_SCHEMA,
      threshold: THRESHOLD_SCHEMA,
      enabled: { type: 'boolean', description: 'Whether the task is created enabled.' },
      description: { type: 'string', description: 'Optional; a non-empty label for the task.' },
    },
    required: ['pool', 'schedule', 'threshold', 'enabled'],
  },
  requiredRole: Role.Full,
  mutating: true,
  destructiveness: 'reversible',
  normalizeArgs(rawArgs) {
    const { pool, fields } = parseScrubCreate(rawArgs);
    return { pool, ...fields };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const { pool: name, fields } = parseScrubCreate(rawArgs);
    const pool = await resolvePool(ctx, name);
    const existing = await existingTasksSentence(ctx, pool);
    return [
      {
        method: 'pool.query',
        params: queryParams([['name', '=', name]]),
        description:
          `Look up pool "${name}" by name, to send the id the system holds it under — ` +
          `${pool.id} when this plan was made. Changes nothing. If no pool of that name ` +
          'is listed when this runs, nothing is created.',
      },
      {
        method: 'pool.scrub.create',
        params: [{ pool: pool.id, ...fields }],
        description:
          `Create a scrub task for pool "${name}" with ${fieldsText(fields).join(', ')}. ` +
          `No unit is reported for the threshold and none is applied. ${existing}`,
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const { pool: name, fields } = parseScrubCreate(rawArgs);
    // Resolved again: the token binds the name, not the plan's id. A pool that
    // is gone fails here, before anything is created.
    const pool = await resolvePool(ctx, name);
    const created: unknown = await firstValueFrom(
      ctx.system.client.api.call('pool.scrub.create', [{ pool: pool.id, ...fields }]),
    );
    const task = recordOrNull(created) === null ? null : scrubTaskRow(created);
    return {
      pool: name,
      pool_id: pool.id,
      requested: fields,
      task,
      confirmed:
        task === null
          ? null
          : agreement(
              { pool_id: pool.id, ...comparableOfFields(fields) },
              { pool_id: task.pool_id, ...comparableOfRow(task) },
            ),
    };
  },
};

interface ScrubUpdate {
  id: number;
  fields: ScrubTaskFields;
}

function parseScrubUpdate(args: Record<string, unknown>): ScrubUpdate {
  const id = requiredId(args['id']);
  const fields = parseScrubFields(args);
  if (Object.keys(fields).length === 0) {
    throw new Error('Nothing to change: pass at least one of schedule, threshold, enabled, description');
  }
  return { id, fields };
}

/**
 * The id is compared on the response and the first row is never taken: a
 * filter that did not apply comes back as the whole table.
 */
function scrubTaskWithId(rows: unknown, id: number): ScrubTaskRow | null {
  if (!Array.isArray(rows)) return null;
  for (const row of rows) {
    const held = recordOrNull(row);
    if (held !== null && numberOrNull(held['id']) === id) return scrubTaskRow(held);
  }
  return null;
}

function readScrubTask(ctx: ToolContext, id: number): Promise<unknown> {
  return firstValueFrom(ctx.system.client.api.query('pool.scrub.query', [['id', '=', id]]));
}

function changesText(fields: ScrubTaskFields, task: ScrubTaskRow): string[] {
  return [
    ...(fields.schedule === undefined
      ? []
      : [`${scheduleText(fields.schedule)} (now ${scheduleText(task.schedule)})`]),
    ...(fields.threshold === undefined
      ? []
      : [`${thresholdText(fields.threshold)} (now ${thresholdText(task.threshold)})`]),
    ...(fields.enabled === undefined
      ? []
      : [`${enabledText(fields.enabled)} (now ${enabledText(task.enabled)})`]),
    ...(fields.description === undefined
      ? []
      : [
          `description "${fields.description}" (now ${
            task.description === null ? 'none reported' : `"${task.description}"`
          })`,
        ]),
  ];
}

const SCRUB_UPDATE_GUIDANCE =
  '`requested` is exactly what was sent. `previous` is the task as read ' +
  'immediately before the call, and `resulting` is the task read back off the ' +
  'response the update itself answered with — never copied from the request. ' +
  `${SCRUB_TASK_FIELDS} \`previous\` is null where that read failed or listed no ` +
  'such task, and `resulting` is null where the response was not a record. ' +
  '`lookup` says what the read did: `FOUND`, `NOT_FOUND` (deleted between the ' +
  'plan and the confirmation), or `UNREADABLE` with `lookup_error` naming why; ' +
  'THE UPDATE IS ATTEMPTED IN ALL THREE CASES, because what runs must be what was ' +
  'approved. Only the fields that were SENT are compared. `changed` is true where ' +
  '`previous` and `resulting` differ in one of them and false where they agree in ' +
  'all, WHICH IS TWO OUTCOMES AND NOT ONE: the task already held those values, or ' +
  'the call did not apply. `confirmed` is what tells those apart, and `changed` ' +
  'must not be read without it. `confirmed` is whether `resulting` holds every ' +
  'value sent: true is the system reporting back what was asked for; FALSE IS NOT ' +
  'A SUCCESS — the call did not reject and at least one value was stored as ' +
  'something else, compared as the strings were spelled; null is a response in ' +
  'which some value sent could not be read back and none read back as different. ' +
  'Both are null wherever a reading they need is missing — `changed` is null ' +
  'whenever `previous` or `resulting` is, or where no compared field differs and ' +
  'one could not be read on either side.';

export const poolScrubTaskUpdate: MutatingTool = {
  name: 'pool_scrub_task_update',
  description:
    'Changes one periodic scrub task on this TrueNAS system: its schedule, ' +
    'threshold, description or whether it is enabled. Two-phase: called without ' +
    'a confirmation_token it returns a plan for user approval; called with one ' +
    'it sends the change. `id` is the task\'s id as `pool_scrub_tasks_list` ' +
    'reports it; PLANNING AGAINST AN id NO SCRUB TASK HAS FAILS, naming it. ONLY ' +
    'THE FIELDS PASSED ARE SENT, and at least one is required; the pool a task ' +
    'scrubs is not changed by this tool. `schedule`, when passed, takes ALL FIVE ' +
    'cron fields — `minute`, `hour`, `dom`, `month`, `dow` — and refuses a ' +
    'schedule missing any of them, because what the system would do with a ' +
    'missing one is not established. `threshold` is passed through as given: NO ' +
    'UNIT IS REPORTED FOR IT AND NONE IS APPLIED HERE. `description`, when passed, ' +
    'must be non-empty, so this tool cannot clear one. `enabled: false` STOPS THE ' +
    'POOL BEING SCRUBBED ON THAT SCHEDULE AND ANNOUNCES THAT NOWHERE — a pool whose ' +
    'every task is disabled is not scrubbed on a schedule at all. THE PLAN STATES ' +
    'EACH VALUE SENT BESIDE THE ONE THE TASK HOLDS NOW, with the schedule as its ' +
    'five cron fields exactly. SENDING A TASK A VALUE IT ALREADY HOLDS IS NOT AN ' +
    'ERROR. This tool cannot create, delete or run a task; `pool_scrub_task_create` ' +
    'creates one.',
  resultGuidance: SCRUB_UPDATE_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      id: {
        type: 'integer',
        description: `The scrub task's \`id\`, as ${SCRUB_TASK_IDS_FROM} reports it on the system being targeted.`,
      },
      schedule: SCHEDULE_SCHEMA,
      threshold: THRESHOLD_SCHEMA,
      enabled: { type: 'boolean', description: 'true enables the task, false disables it.' },
      description: { type: 'string', description: 'A non-empty label for the task.' },
    },
    required: ['id'],
  },
  requiredRole: Role.Full,
  mutating: true,
  destructiveness: 'reversible',
  // An id means a different task on every system.
  singleSystem: true,
  normalizeArgs(rawArgs) {
    const { id, fields } = parseScrubUpdate(rawArgs);
    return { id, ...fields };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const { id, fields } = parseScrubUpdate(rawArgs);
    const task = scrubTaskWithId(await readScrubTask(ctx, id), id);
    if (task === null) {
      throw new Error(`No scrub task with id ${id} on this system — ids come from ${SCRUB_TASK_IDS_FROM}`);
    }
    const already =
      agreement(comparableOfFields(fields), comparableOfRow(task)) === true
        ? ' The task already holds every value this sends, which is not an error.'
        : '';
    return [
      {
        method: 'pool.scrub.query',
        params: queryParams([['id', '=', id]]),
        description:
          `Read this system's scrub task with id ${id}, to report what it held before ` +
          'the change. Changes nothing.',
      },
      {
        method: 'pool.scrub.update',
        params: [id, fields],
        description:
          `Change the scrub task with id ${id} on pool ` +
          `${task.pool_name === null ? NOT_READ : `"${task.pool_name}"`}: ` +
          `${changesText(fields, task).join('; ')}. Only these fields are sent, and no unit ` +
          `is reported for the threshold.${already}`,
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const { id, fields } = parseScrubUpdate(rawArgs);
    let previous: ScrubTaskRow | null = null;
    let lookupError: string | null = null;
    try {
      previous = scrubTaskWithId(await readScrubTask(ctx, id), id);
    } catch (reason) {
      lookupError = errorText(reason);
    }
    // Issued whatever the read said: skipping it for a task the read no longer
    // lists would be `execute` branching on state the confirmation token cannot
    // bind.
    const updated: unknown = await firstValueFrom(
      ctx.system.client.api.call('pool.scrub.update', [id, fields]),
    );
    const resulting = recordOrNull(updated) === null ? null : scrubTaskRow(updated);
    const wanted = comparableOfFields(fields);
    // Compares the two readings, never the request: a response still holding
    // the old value is a call that did not apply.
    let same: boolean | null = null;
    if (previous !== null && resulting !== null) {
      const before = comparableOfRow(previous);
      same = agreement(
        Object.fromEntries(Object.keys(wanted).map((key) => [key, before[key]])),
        comparableOfRow(resulting),
      );
    }
    return {
      id,
      requested: fields,
      lookup: lookupError !== null ? 'UNREADABLE' : previous === null ? 'NOT_FOUND' : 'FOUND',
      lookup_error: lookupError,
      previous,
      resulting,
      changed: same === null ? null : !same,
      confirmed: resulting === null ? null : agreement(wanted, comparableOfRow(resulting)),
    };
  },
};

/**
 * `pool_scrub_run`. `pool.scrub.scrub`, not `pool.scrub.run` (the periodic
 * tasks' entry: takes a threshold, no job, cannot pause or stop) nor the
 * id-keyed `pool.scrub`, so nothing is resolved before the call. What a
 * START's job ending corresponds to is unconfirmed, so the pool's scan record
 * is read when the watch ends. Only a missing pool is refused at plan time:
 * what the middleware does with an action that does not apply is unconfirmed.
 */

type ScrubRunParams = JobParams<ApiSurface, 'pool.scrub.scrub'>;

type ScrubRunAction = NonNullable<ScrubRunParams[1]>;

/** `satisfies` so that a client release renaming one fails to compile here. */
const SCRUB_ACTIONS = ['START', 'PAUSE', 'STOP'] as const satisfies readonly ScrubRunAction[];

interface ScrubRunArgs {
  pool: string;
  action: ScrubRunAction;
}

function isScrubAction(value: string): value is ScrubRunAction {
  return (SCRUB_ACTIONS as readonly string[]).includes(value);
}

/** Strict on the action: no case folding. */
function parseScrubRunArgs(args: Record<string, unknown>): ScrubRunArgs {
  const pool = textOrNull(args['pool']);
  if (pool === null) {
    throw new Error('"pool" is required and must be a pool name');
  }
  const action = args['action'];
  if (typeof action !== 'string' || !isScrubAction(action)) {
    throw new Error(`"action" is required and must be one of ${SCRUB_ACTIONS.join(', ')}`);
  }
  return { pool, action };
}

/** A ceiling on this tool's patience, not an estimate of the job. */
const SCRUB_RUN_WATCH_MS = 30_000;
const SCRUB_RUN_WATCH_SECONDS = SCRUB_RUN_WATCH_MS / 1000;

const SCRUB_JOB_SUCCESS_STATES = new Set(['SUCCESS', 'FINISHED']);

const SCRUB_ACTION_EFFECTS: Record<ScrubRunAction, string> = {
  START:
    'A scrub reads every block of the pool and checks it against its checksum. It destroys ' +
    'nothing, and it writes only to repair a block it finds damaged where the pool holds a good ' +
    'copy. It competes with the pool\'s ordinary I/O for as long as it runs, which on a large ' +
    'pool is hours or days, so the pool can be slower meanwhile. Where a scrub is paused, ZFS ' +
    'resumes it from where it paused rather than starting over (unconfirmed through this method).',
  PAUSE:
    'Pausing keeps the scrub\'s progress, and a later START resumes it from there. A paused ' +
    'scrub stays paused until it is started again — it does not resume on its own.',
  STOP:
    'STOPPING CANCELS THE SCRUB AND DISCARDS ITS PROGRESS: a later START begins again from the ' +
    'first block, and nothing resumes the one stopped. To keep the progress, PAUSE instead.',
};

function scrubStateSentence(report: ScrubReport): string {
  const state = report.state === null ? 'a scrub with no state this tool could read' : `\`${report.state}\``;
  return (
    `Its last scrub read as ${state} when this plan was made, as \`storage_scrub_history\` ` +
    'reports it. THAT READING IS FROM PLAN TIME AND IS NOT RE-CHECKED when the call runs. What ' +
    'the system does with this action where the scrub is not in a state it applies to — a START ' +
    'while a scrub or resilver is running, a PAUSE or STOP with none running — is (unconfirmed) ' +
    'here, and this plan does not refuse it.'
  );
}

interface PoolAfterWatch {
  lookup: 'FOUND' | 'NOT_FOUND' | 'UNREADABLE';
  error: string | null;
  row: Record<string, unknown> | null;
}

/**
 * Caught rather than thrown: the mutation has already been sent, and a read
 * failing after it is not the call failing.
 */
async function readPoolAfterWatch(ctx: ToolContext, name: string): Promise<PoolAfterWatch> {
  let rows: unknown;
  try {
    rows = await firstValueFrom(ctx.system.client.api.query('pool.query', [['name', '=', name]]));
  } catch (reason) {
    return { lookup: 'UNREADABLE', error: errorText(reason), row: null };
  }
  const row = poolRowNamed(rows, name);
  return { lookup: row === null ? 'NOT_FOUND' : 'FOUND', error: null, row };
}

interface ScrubAttempt {
  lookup: PoolAfterWatch['lookup'];
  error: string | null;
  scrub: ScrubReport | null;
}

async function attemptScrubReport(ctx: ToolContext, name: string): Promise<ScrubAttempt> {
  const { lookup, error, row } = await readPoolAfterWatch(ctx, name);
  return { lookup, error, scrub: row === null ? null : scrubReportOf(row['topology'], row['scan']) };
}

/** Bears on choosing the tool as well as reading it, so it is in both description and guidance. */
const SCRUB_FOLLOW_UP =
  'TO FOLLOW A SCRUB AFTERWARDS, call `storage_scrub_history` for the pool\'s state, start time, ' +
  'running error count and progress, and `tasks_recent_runs` with this result\'s `job_id` for the job\'s ' +
  'own state and progress. ';

const SCRUB_RUN_GUIDANCE =
  '`scrub` is the pool\'s last scrub READ WHEN THE WATCH ENDS, in exactly the fields and states ' +
  '`storage_scrub_history` reports — so after a START, `SCANNING` is a scrub running on the pool ' +
  'then; after a PAUSE, `PAUSED`; after a STOP, `CANCELED`. Any other state there means the ' +
  'action had not shown on the pool by the time it was read, and `FINISHED` after a START can be ' +
  'the record of an EARLIER scrub — compare `started_at`. `scrub_lookup` is `FOUND` where that ' +
  'read listed the pool, `NOT_FOUND` where it completed and did not, and `UNREADABLE` where it ' +
  'failed, with `scrub_read_error` saying why; `scrub` is null under the last two, which is this ' +
  'tool being unable to say and not the scrub having failed. ' +
  SCRUB_PROGRESS_GUIDANCE +
  ' ' +
  SCRUB_FOLLOW_UP +
  '`ended` is whether the job was ESTABLISHED to have reached a state it will not move out of; ' +
  'FALSE MEANS NOTHING WAS ESTABLISHED AND IS NOT ONE ANSWER — the job is still going, or ' +
  'following it failed, or it reached a state the client does not treat as final, or no job was ' +
  'seen at all — and IN NONE OF THEM HAS ANYTHING FAILED. Whether a START\'s job ends when the ' +
  'scrub has been started or only when the scrub stops running is (unconfirmed), so `ended` false ' +
  'after a START is not evidence the scrub did not start, and `scrub` is the reading to go by. ' +
  '`succeeded` is true where the job ENDED in `SUCCESS` or `FINISHED`, false where it ENDED in ' +
  'any other state, and null wherever `ended` is false. `job_state` is the state the system last ' +
  'reported; `error` the text the job recorded, which is where a refusal says why; `finished_at` ' +
  'when the job ended, as ISO 8601 UTC, only where `ended` is true. `job_id` comes from the job ' +
  'event that named this request and is null where none was seen within the watch, WHICH DOES ' +
  'NOT MEAN NOTHING STARTED. `watched_seconds` is the ceiling that applied, not how long the ' +
  'watch lasted. ' +
  WATCH_ERROR_GUIDANCE;

export const poolScrubRun: MutatingTool = {
  name: 'pool_scrub_run',
  description:
    'Starts, pauses or stops a scrub on one named data pool now, rather than at the next scheduled ' +
    'scrub. Two-phase: called without a confirmation_token it returns a plan for user approval; ' +
    'called with one it makes the call. `pool` is the pool\'s NAME, as `storage_pool_status` ' +
    'reports it; a name no data pool has fails the plan, naming it, and the boot pool is not ' +
    'covered. `action` is `START`, `PAUSE` or `STOP`. A scrub reads every block and checks it, ' +
    'destroys nothing, and slows the pool\'s ordinary I/O while it runs. PAUSE keeps the scrub\'s ' +
    'progress and a later START resumes it; STOP DISCARDS THE PROGRESS, and the next START begins ' +
    'from the first block. The plan states the pool\'s last scrub as read when it was made. What ' +
    'the system does with an action that does not apply — a START while a scrub or resilver is ' +
    'running, a PAUSE or STOP with none running — is (unconfirmed) here and is not refused by the ' +
    'plan; a refusal by the system arrives as the job\'s `error` or as a failed call. THE RESULT ' +
    `IS ABOUT THE MOMENT THE WATCH ENDED: this tool follows the job for at most ` +
    `${SCRUB_RUN_WATCH_SECONDS} seconds, then reads the pool and returns, leaving any scrub ` +
    'running — it never waits for a scrub to finish. A failure BEFORE anything was seen of the job ' +
    'fails this call, and even then the action MAY HAVE BEEN TAKEN: read `storage_scrub_history` ' +
    'rather than assuming nothing happened. This tool does not change the periodic scrub tasks; ' +
    '`pool_scrub_task_create` and `pool_scrub_task_update` do. `job_abort` does not stop a scrub; ' +
    'STOP here does. ' +
    SCRUB_FOLLOW_UP.trimEnd(),
  resultGuidance: SCRUB_RUN_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      pool: {
        type: 'string',
        description: 'The data pool\'s name, as `storage_pool_status` reports it.',
      },
      action: {
        type: 'string',
        enum: [...SCRUB_ACTIONS],
        description: '`START` a scrub (or resume a paused one), `PAUSE` it, or `STOP` it.',
      },
    },
    required: ['pool', 'action'],
  },
  requiredRole: Role.Full,
  mutating: true,
  // Destroys no data. The progress STOP discards is not recoverable; the
  // description and plan say so.
  destructiveness: 'reversible',
  normalizeArgs(rawArgs) {
    const { pool, action } = parseScrubRunArgs(rawArgs);
    return { pool, action };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const args = parseScrubRunArgs(rawArgs);
    const row = await readPoolNamed(ctx, args.pool);
    const report = scrubReportOf(row['topology'], row['scan']);
    const params: ScrubRunParams = [args.pool, args.action];
    return [
      {
        method: 'pool.scrub.scrub',
        params,
        description:
          `${args.action} a scrub on pool "${args.pool}". ${SCRUB_ACTION_EFFECTS[args.action]} ` +
          `${scrubStateSentence(report)} This starts a background job; the job is then followed ` +
          "through the client's own tracking, which reads `core.get_jobs` and changes nothing, for " +
          `at most ${SCRUB_RUN_WATCH_SECONDS} seconds. A scrub continues after that.`,
      },
      {
        method: 'pool.query',
        params: queryParams([['name', '=', args.pool]]),
        description:
          `Read pool "${args.pool}" WHEN THE WATCH ABOVE ENDS — up to ${SCRUB_RUN_WATCH_SECONDS} ` +
          'seconds after the call, and not when any scrub finishes — to report where its scrub ' +
          'stands then. Changes nothing.',
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const args = parseScrubRunArgs(rawArgs);
    const api = ctx.system.client.api;
    const params: ScrubRunParams = [args.pool, args.action];
    const job = await watchJob(api, api.callAndGetJobId('pool.scrub.scrub', params), {
      watchMs: SCRUB_RUN_WATCH_MS,
      successStates: SCRUB_JOB_SUCCESS_STATES,
    });
    return scrubRunResult(ctx, args, job);
  },
  task: {
    method: 'pool.scrub.scrub',
    async start(ctx, rawArgs) {
      const args = parseScrubRunArgs(rawArgs);
      const params: ScrubRunParams = [args.pool, args.action];
      return firstValueFrom(ctx.system.client.api.callAndGetJobId('pool.scrub.scrub', params));
    },
    async finish(ctx, record) {
      const [pool, action] = Array.isArray(record['arguments']) ? (record['arguments'] as unknown[]) : [];
      const args = parseScrubRunArgs({ pool, action });
      const job = jobReport(record, {
        jobId: numberOrNull(record['id']),
        ended: true,
        watchError: null,
        successStates: SCRUB_JOB_SUCCESS_STATES,
      });
      return scrubRunResult(ctx, args, job);
    },
  },
};

/** `pool_scrub_run`'s result once its job is watched, or has ended as a task. */
async function scrubRunResult(ctx: ToolContext, args: ScrubRunArgs, job: WatchedJob): Promise<unknown> {
  const read = await attemptScrubReport(ctx, args.pool);
  return {
    pool: args.pool,
    action: args.action,
    scrub_lookup: read.lookup,
    scrub_read_error: read.error,
    scrub: read.scrub,
    watched_seconds: SCRUB_RUN_WATCH_SECONDS,
    ...job,
  };
}

/** The categories whose loss faults the pool; the redundancy check covers these alone. */
const DATA_CATEGORIES: readonly string[] = ['data', 'special', 'dedup'];

interface LocatedDevice {
  category: (typeof VDEV_CATEGORIES)[number];
  device: Record<string, unknown>;
  /** The top-level vdev, which is the leaf itself where it stands alone. */
  vdev: Record<string, unknown>;
  /** `[]` for a leaf on its own. */
  members: Record<string, unknown>[];
  /** The vdev for a direct member, the leaf itself on its own. */
  parent: Record<string, unknown>;
  /** 0 for a vdev on its own, 1 for a direct member, more for one nested deeper. */
  depth: number;
}

/** Null where they are not a list of records; absent or null children are a leaf. */
function childNodes(node: Record<string, unknown>): Record<string, unknown>[] | null {
  const children = node['children'] ?? [];
  if (!Array.isArray(children)) return null;
  const records = children.map((child) => recordOrNull(child));
  return records.every((child) => child !== null) ? (records as Record<string, unknown>[]) : null;
}

/**
 * The one leaf whose `disk` is `disk`. A disk listed twice (a spare in use, in
 * `spare` and inside the vdev it stands in for) is refused, since the listings
 * do not say which role a change reaches; so is a topology not read in full,
 * whose unread part could hold the second listing.
 */
function locateDevice(pool: string, row: Record<string, unknown>, disk: string): LocatedDevice {
  const topology = recordOrNull(row['topology']);
  const unreadable = new Error(
    `The topology of pool "${pool}" could not be read in full, so where disk "${disk}" sits in it ` +
      'cannot be established',
  );
  if (topology === null) throw unreadable;
  const found: LocatedDevice[] = [];
  let complete = true;
  const walk = (
    category: LocatedDevice['category'],
    vdev: Record<string, unknown>,
    members: Record<string, unknown>[],
    parent: Record<string, unknown>,
    node: Record<string, unknown>,
    depth: number,
  ): void => {
    if (textOrNull(node['disk']) === disk) found.push({ category, device: node, vdev, members, parent, depth });
    const children = childNodes(node);
    if (children === null) {
      complete = false;
      return;
    }
    for (const child of children) walk(category, vdev, members, node, child, depth + 1);
  };
  for (const category of VDEV_CATEGORIES) {
    // A missing category is an older middleware; one that is not a list is unread.
    const vdevs: unknown = topology[category] ?? [];
    if (!Array.isArray(vdevs)) {
      complete = false;
      continue;
    }
    for (const value of vdevs) {
      const vdev = recordOrNull(value);
      if (vdev === null) {
        complete = false;
        continue;
      }
      walk(category, vdev, childNodes(vdev) ?? [], vdev, vdev, 0);
    }
  }
  if (!complete) throw unreadable;
  if (found.length > 1) {
    throw new Error(
      `Disk "${disk}" is listed ${found.length} times in pool "${pool}"'s topology ` +
        `(${found.map((entry) => entry.category).join(', ')}) — a spare in use is listed as a ` +
        'spare and again inside the vdev it stands in for — so which role a change would reach ' +
        'cannot be said, and nothing is planned',
    );
  }
  if (found.length === 0) {
    throw new Error(
      `No disk "${disk}" in pool "${pool}"'s topology — \`storage_pool_topology\` names each ` +
        'device by `disk`',
    );
  }
  return found[0];
}

/** Its disk, else the name ZFS gives its slot. */
function memberName(node: Record<string, unknown>): string {
  return textOrNull(node['disk']) ?? textOrNull(node['name']) ?? '(unnamed)';
}

function statusText(node: Record<string, unknown>): string {
  return textOrNull(node['status']) ?? 'state not readable';
}

/**
 * RAIDZ carries its parity in its type. Whether a dRAID's type does is
 * (unconfirmed), so a bare `DRAID` falls back to the ZFS name (`draid2:…`).
 */
function parityOf(vdev: Record<string, unknown>): number | null {
  const type = textOrNull(vdev['type']) ?? '';
  const spelled =
    /^(?:RAIDZ|DRAID)([1-3])$/.exec(type) ??
    (type === 'DRAID' ? /^draid([1-3]):/.exec(textOrNull(vdev['name']) ?? '') : null);
  return spelled === null ? null : Number(spelled[1]);
}

function vdevSentence(disk: string, located: LocatedDevice): string {
  const { category, device, vdev, members, depth } = located;
  if (depth === 0) {
    return `Disk "${disk}" is a \`${category}\` vdev on its own, and is now ${statusText(device)}.`;
  }
  const states = (nodes: Record<string, unknown>[]) =>
    nodes.map((member) => `${memberName(member)} ${statusText(member)}`).join(', ');
  const type = textOrNull(vdev['type']);
  // The vdev's member list names the intermediate node, not a deeper device.
  const nested =
    depth > 1
      ? ` It sits beneath ${memberName(located.parent)} (${textOrNull(located.parent['type']) ?? 'type not readable'}), ` +
        `whose members are ${states(childNodes(located.parent) ?? [])}.`
      : '';
  return (
    `Disk "${disk}" is in a ${type === null ? 'vdev of a type not readable' : `${type} vdev`} in ` +
    `the \`${category}\` category, now ${statusText(device)}; its members are ${states(members)}.${nested}`
  );
}

/**
 * Every case that cannot be read refuses: a redundancy check defaulting to
 * "safe" is the costly direction. A running or unreadable resilver refuses too,
 * pool-wide because the scan record is, since a member being resilvered reads
 * ONLINE before it holds its data.
 */
function offlineRefusal(pool: string, disk: string, found: DeviceFound): string | null {
  const { category, device, vdev, members, depth } = found.located;
  if (!DATA_CATEGORIES.includes(category) || textOrNull(device['status']) === 'OFFLINE') return null;
  const refuse = (reason: string) => `Refusing to take disk "${disk}" offline in pool "${pool}": ${reason}`;
  if (depth === 0) {
    return refuse(`it is a \`${category}\` vdev on its own — a stripe — so taking it offline faults the pool`);
  }
  if (depth > 1) {
    return refuse(
      'it sits beneath another device inside its vdev (one being replaced, or covered by a spare), ' +
        'which the redundancy check here does not cover, so the check could not be made',
    );
  }
  if (found.resilvering !== false) {
    return refuse(
      found.resilvering
        ? 'a resilver is running on the pool, and a member being resilvered reads ONLINE before it ' +
            'holds all of its data, so how many members can serve the vdev cannot be counted'
        : 'whether a resilver is running on the pool could not be read, and a member being ' +
            'resilvered reads ONLINE before it holds all of its data, so the check could not be made',
    );
  }
  const others = members.filter((member) => member !== device);
  if (others.some((member) => textOrNull(member['status']) === null)) {
    return refuse('the state of another member of its vdev could not be read, so the check could not be made');
  }
  const othersOnline = others.filter((member) => textOrNull(member['status']) === 'ONLINE').length;
  const type = textOrNull(vdev['type']);
  if (type === 'MIRROR') {
    return othersOnline === 0 ? refuse('no other member of its mirror is ONLINE') : null;
  }
  const parity = parityOf(vdev);
  if (parity === null) {
    return refuse(
      `its vdev's type (${type ?? 'not readable'}) is not one whose redundancy this tool can read, so ` +
        'the check could not be made',
    );
  }
  const notOnline = others.length - othersOnline + 1;
  return notOnline > parity
    ? refuse(
        `${notOnline} of its ${type}'s ${members.length} members would be not ONLINE, more than ` +
          `its parity of ${parity} covers`,
      )
    : null;
}

/** Only a member of a vdev holding pool data has the rest of its vdev to be resilvered from. */
function onlineEffect(located: LocatedDevice): string {
  if (located.category === 'cache' || located.category === 'spare') {
    return ` It is a \`${located.category}\` device, which holds no data the pool depends on, so ` +
      'nothing the pool needs is resilvered onto it.';
  }
  if (located.depth === 0) {
    return ' It is a vdev on its own, so there is no other copy beside it in its vdev to resilver from.';
  }
  // Only a device that was taken offline is known to come back: one that
  // faulted, or was pulled, rejoins only if it can be opened again.
  if (textOrNull(located.device['status']) !== 'OFFLINE') {
    return ' It is not OFFLINE now, so it rejoins its vdev and is resilvered only if it can ' +
      'be opened again, which this call does not establish.';
  }
  return ' A RESILVER FOLLOWS: ZFS rewrites onto the device what it missed while it was away, ' +
    'reading it from the rest of its vdev, which takes time.';
}

interface DeviceArgs {
  pool: string;
  disk: string;
  online: boolean;
}

function parseDeviceArgs(args: Record<string, unknown>): DeviceArgs {
  const pool = textOrNull(args['pool']);
  if (pool === null) throw new Error('"pool" is required and must be a pool name');
  const disk = textOrNull(args['disk']);
  if (disk === null) {
    throw new Error('"disk" is required and must be a disk name, as `storage_pool_topology` reports it');
  }
  const online = args['online'];
  if (typeof online !== 'boolean') throw new Error('"online" is required and must be a boolean');
  return { pool, disk, online };
}

interface DeviceFound {
  poolId: number;
  guid: string;
  located: LocatedDevice;
  resilvering: boolean | null;
}

/** Null where the scan could not be read; a null scan is a pool never scanned. */
function resilverRunning(row: Record<string, unknown>): boolean | null {
  if (row['scan'] === null) return false;
  const scan = recordOrNull(row['scan']);
  const operation = scan === null ? null : textOrNull(scan['function']);
  const state = scan === null ? null : textOrNull(scan['state']);
  if (operation === null || state === null) return null;
  return operation === 'RESILVER' && state === 'SCANNING';
}

/** Made at plan time and again in `execute`: the token binds names, not the ids the plan read. */
async function readDevice(ctx: ToolContext, args: DeviceArgs): Promise<DeviceFound> {
  const row = await readPoolNamed(ctx, args.pool);
  const poolId = numberOrNull(row['id']);
  if (poolId === null) {
    throw new Error(`Pool "${args.pool}" is listed with no id this tool could read, so no device in it can be named`);
  }
  const located = locateDevice(args.pool, row, args.disk);
  const guid = textOrNull(located.device['guid']);
  if (guid === null) {
    throw new Error(
      `Disk "${args.disk}" in pool "${args.pool}" reported no GUID this tool could read, and the GUID is ` +
        'what the call names it by',
    );
  }
  return { poolId, guid, located, resilvering: resilverRunning(row) };
}

/**
 * Matched on the GUID, not `disk`, which a faulted or pulled device can lose.
 * Unreadable parts are passed over.
 */
function deviceWithGuid(row: Record<string, unknown>, guid: string): Record<string, unknown> | null {
  const topology = recordOrNull(row['topology']);
  const search = (nodes: unknown): Record<string, unknown> | null => {
    for (const value of Array.isArray(nodes) ? nodes : []) {
      const node = recordOrNull(value);
      if (node === null) continue;
      if (textOrNull(node['guid']) === guid) return node;
      const nested = search(node['children']);
      if (nested !== null) return nested;
    }
    return null;
  };
  for (const category of VDEV_CATEGORIES) {
    const node = topology === null ? null : search(topology[category]);
    if (node !== null) return node;
  }
  return null;
}

const DEVICE_GUIDANCE =
  '`pool_id` and `guid` are what the call was sent, read immediately before it, ' +
  'and `category` is the role the device serves in the pool, as ' +
  '`storage_pool_topology` names it. `previous_status` is the device\'s ZFS state ' +
  'read immediately before the call, null where it reported none this tool ' +
  'could read. `resulting_status` is its state read again immediately after the ' +
  'call, finding the device by its GUID, and IS NEVER INFERRED FROM THE CALL ' +
  'RETURNING. AN ONLINE THAT WORKED IS NOT A DEVICE THAT IS REPAIRED: it can read ' +
  '`ONLINE` while the resilver of what it missed is still running — the pool\'s ' +
  'scan, which `storage_scrub_history` reports — or still read `FAULTED` or ' +
  '`UNAVAIL` for a disk that has failed. `resulting_lookup` says what that read ' +
  'did: `FOUND`; `NOT_FOUND`, where the pool was not listed under its name or no ' +
  'device in its topology carried that GUID, which includes a topology that ' +
  'could not be read; or `UNREADABLE`, the read failing, with ' +
  '`resulting_read_error` naming why and null otherwise. `resulting_status` is ' +
  'null under the last two AND under `FOUND` where the device reported no state ' +
  'this tool could read, so the lookup alone does not separate them. A read ' +
  'after the call that failed is not a failed call: the call had already been ' +
  'made. `changed` compares the two readings, never the request, and is null ' +
  'wherever either reading is, which is not "nothing changed".';

export const poolDeviceSetOnline: MutatingTool = {
  name: 'pool_device_set_online',
  description:
    'Takes one device in a data pool offline, or brings it back online, on this ' +
    'TrueNAS system. Two-phase: called without a confirmation_token it returns a ' +
    'plan for user approval; called with one it sends the change. `pool` is the ' +
    'pool\'s NAME as `storage_pool_status` reports it, and `disk` the device as ' +
    '`storage_pool_topology` reports it in `disk`; the boot pool is not covered. ' +
    '`online` is required: false takes the device offline, true brings it back. A ' +
    'pool or disk this system does not list fails the plan, naming which; so does ' +
    'a disk listed more than once — a spare in use is listed as a spare and again ' +
    'inside the vdev it stands in for — and a topology that could not be read in ' +
    'full. TAKING A DEVICE OFFLINE IS REFUSED, AT PLAN TIME AND AGAIN WHEN THE CALL ' +
    'IS MADE, wherever its vdev would be left unable to serve its data: a `data`, ' +
    '`special` or `dedup` device that is a vdev on its own (a stripe); the last ' +
    'ONLINE member of a mirror; a RAIDZ or dRAID member where the members not ' +
    'ONLINE, counting this one, would exceed the parity; any device whose vdev\'s ' +
    'type could not be read, or in whose vdev another member\'s state could not ' +
    'be read; and any device that sits beneath another device inside its vdev (one being replaced, or ' +
    'covered by a spare). EVERY `data`, `special` OR `dedup` DEVICE NOT ALREADY ' +
    'OFFLINE IS ALSO REFUSED WHILE A RESILVER IS RUNNING ON THE POOL, or where ' +
    'whether one is could not be read, because a member being resilvered reads ' +
    'ONLINE before it holds all of its data and the count would take it for a ' +
    'working copy. A device already OFFLINE is not refused. A `log`, `cache` or `spare` device is not refused, ' +
    'and the plan names which it is. The plan states the vdev\'s type and every ' +
    'member\'s current state. dRAID parity is read from the vdev\'s type, or from ' +
    'its name where the type does not carry it, (unconfirmed) that either does; ' +
    'where neither does, the device is refused. Whether the system itself refuses ' +
    'an offline that would fault the pool is (unconfirmed), and this tool does not ' +
    'rely on it. The device is named to the system by its vdev GUID, ' +
    '(unconfirmed) that the call takes the GUID rather than a device path. ' +
    'BRINGING A DEVICE ONLINE DOES NOT REPAIR IT: a member of a mirror or a ' +
    'parity vdev that was taken OFFLINE is then resilvered with what it missed, ' +
    'while one that faulted or was pulled rejoins only if it can be opened again, ' +
    'which the call does not establish, and a disk that has failed stays failed; ' +
    'the plan says which of those the device\'s current state puts it in. A device already in the ' +
    'state asked for is not an error. `destructiveness` is `reversible`: the ' +
    'reverse call brings the device back, and destroys no data either way — but a ' +
    'device taken offline adds nothing to its vdev\'s redundancy until it is back ' +
    'and resilvered.',
  resultGuidance: DEVICE_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      pool: {
        type: 'string',
        description: 'The data pool\'s name, as `storage_pool_status` reports it.',
      },
      disk: {
        type: 'string',
        description: 'The device, as `storage_pool_topology` reports it in `disk`, e.g. "sdb".',
      },
      online: {
        type: 'boolean',
        description: 'false takes the device offline; true brings it back online.',
      },
    },
    required: ['pool', 'disk', 'online'],
  },
  requiredRole: Role.Full,
  mutating: true,
  destructiveness: 'reversible',
  // A disk name means a different disk on every system.
  singleSystem: true,
  normalizeArgs(rawArgs) {
    const { pool, disk, online } = parseDeviceArgs(rawArgs);
    return { pool, disk, online };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const args = parseDeviceArgs(rawArgs);
    const found = await readDevice(ctx, args);
    const { category, device } = found.located;
    if (!args.online) {
      const refusal = offlineRefusal(args.pool, args.disk, found);
      if (refusal !== null) throw new Error(refusal);
    }
    // Already in the target state is not an error, and gets no effect sentence.
    const status = textOrNull(device['status']);
    const target = args.online ? 'ONLINE' : 'OFFLINE';
    const already = status === target ? ` It is already ${target}, which is not an error.` : '';
    const effect = already !== ''
      ? ''
      : args.online
      ? onlineEffect(found.located) +
        ' Bringing it online does not repair it, and a disk that has failed stays failed.'
      : DATA_CATEGORIES.includes(category)
        ? status === 'ONLINE'
          ? ' Its vdev runs with less redundancy than it has now until the device is back ' +
            'online and resilvered.'
          : // A FAULTED or REMOVED member may hold no working copy at all, so
            // "less redundancy than now" would be a claim this read cannot make.
            ' It is not ONLINE now, so whatever it still adds to its vdev is given up until ' +
            'it is back online and resilvered.'
        : ` It is a \`${category}\` device, which holds no data the pool depends on, so ` +
          'no data redundancy is lost; the pool runs without it until it is back.';
    return [
      {
        method: 'pool.query',
        params: queryParams([['name', '=', args.pool]]),
        description:
          `Read pool "${args.pool}" and its topology, to find disk "${args.disk}" and the ids the ` +
          `call is sent — pool ${found.poolId}, GUID ${found.guid} when this plan was made. ` +
          'Changes nothing. If the pool or the disk is not listed when this runs, nothing is sent' +
          (args.online
            ? '.'
            : ', and the redundancy check is made again on what it reads: a vdev that would now ' +
              'be left unable to serve its data refuses the call rather than sending it.') +
          ' This same read is made again immediately after the call, to report the state that ' +
          'resulted.',
      },
      {
        method: args.online ? 'pool.online' : 'pool.offline',
        params: [found.poolId, { label: found.guid }],
        description:
          `${args.online ? 'Bring' : 'Take'} disk "${args.disk}" ${args.online ? 'online' : 'offline'} ` +
          `in pool "${args.pool}", naming it by its vdev GUID — (unconfirmed) that the call takes ` +
          `the GUID rather than a device path. ${vdevSentence(args.disk, found.located)}` +
          `${effect}${already}`,
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const args = parseDeviceArgs(rawArgs);
    // Not caught: the params come from this read. The redundancy check is made
    // again on it, so a vdev that lost a member since the plan is refused.
    const found = await readDevice(ctx, args);
    if (!args.online) {
      const refusal = offlineRefusal(args.pool, args.disk, found);
      if (refusal !== null) throw new Error(refusal);
    }
    const params: [number, { label: string }] = [found.poolId, { label: found.guid }];
    await firstValueFrom(
      args.online
        ? ctx.system.client.api.call('pool.online', params)
        : ctx.system.client.api.call('pool.offline', params),
    );
    // The call has landed by here, so this read may not fail the tool.
    let lookup: 'FOUND' | 'NOT_FOUND' | 'UNREADABLE' = 'NOT_FOUND';
    let readError: string | null = null;
    let resultingStatus: string | null = null;
    try {
      const rows: unknown = await firstValueFrom(
        ctx.system.client.api.query('pool.query', [['name', '=', args.pool]]),
      );
      const row = poolRowNamed(rows, args.pool);
      const device = row === null ? null : deviceWithGuid(row, found.guid);
      if (device !== null) {
        lookup = 'FOUND';
        resultingStatus = textOrNull(device['status']);
      }
    } catch (reason) {
      lookup = 'UNREADABLE';
      readError = errorText(reason);
    }
    const previousStatus = textOrNull(found.located.device['status']);
    return {
      pool: args.pool,
      disk: args.disk,
      requested_online: args.online,
      pool_id: found.poolId,
      guid: found.guid,
      category: found.located.category,
      previous_status: previousStatus,
      resulting_lookup: lookup,
      resulting_read_error: readError,
      resulting_status: resultingStatus,
      changed:
        previousStatus === null || resultingStatus === null ? null : previousStatus !== resultingStatus,
    };
  },
};

/**
 * `pool_create`, registered `irreversible`: it erases disks the caller
 * chooses, and `catalog/catalog.ts` admits it by identity as one of the
 * policy's exceptions. Weakening any of the following weakens that policy.
 *
 * - Every disk is checked at plan time and again in `execute`, and every read
 *   that fails refuses: `disk.query` reports it in no pool (an absent `pool`
 *   refuses), `boot.get_disks` does not name it, and `disk.details` UNUSED
 *   lists it with a null `exported_zpool` (field names unconfirmed, so a row
 *   without it refuses).
 * - Each disk is named by kernel name and serial: a name like `sdb` can change
 *   after a reboot, and the serial is an argument so the token binds it.
 * - `singleSystem`: a disk name means a different disk on every system.
 * - No encryption: a key would be an argument, recorded verbatim in the audit
 *   trail. No dRAID and no non-data vdevs.
 */

type PoolCreateParams = JobParams<ApiSurface, 'pool.create'>;

type CreateDataVdev = PoolCreateParams[0]['topology']['data'][number];

type PoolLayout = Exclude<CreateDataVdev['type'], `DRAID${string}`>;

interface LayoutRule {
  minDisks: number;
  /** How many of a vdev's disks can fail without losing its data. */
  tolerates: (width: number) => number;
  /** Before ZFS's own overhead. */
  usable: (sizes: number[]) => number;
  /** How {@link LayoutRule.usable} counts, in the plan's words. */
  counts: string;
}

function raidz(parity: number): LayoutRule {
  return {
    minDisks: parity + 2,
    tolerates: () => parity,
    usable: (sizes) => (sizes.length - parity) * Math.min(...sizes),
    counts: `a RAIDZ${parity} vdev stores data on all but ${parity} of its disks, each counted as its smallest`,
  };
}

/**
 * A `Record` over the declared union, so a type the client adds or drops fails
 * to compile. The minimums are from the middleware's `pool_/pool.py` (master),
 * not this surface.
 */
const LAYOUTS: Record<PoolLayout, LayoutRule> = {
  MIRROR: {
    minDisks: 2,
    tolerates: (width) => width - 1,
    usable: (sizes) => Math.min(...sizes),
    counts: 'a mirror stores one copy, the size of its smallest disk',
  },
  RAIDZ1: raidz(1),
  RAIDZ2: raidz(2),
  RAIDZ3: raidz(3),
  STRIPE: {
    minDisks: 1,
    tolerates: () => 0,
    usable: (sizes) => sizes.reduce((total, size) => total + size, 0),
    counts: 'a stripe stores data on all of every disk',
  },
};

function isPoolLayout(value: string): value is PoolLayout {
  return Object.hasOwn(LAYOUTS, value);
}

interface CreateDisk {
  name: string;
  serial: string;
}

interface PoolCreateArgs {
  name: string;
  layout: PoolLayout;
  vdevs: CreateDisk[][];
}

interface DiskIdentity {
  serial: string;
  model: string | null;
  size: number | null;
}

function parseDiskList(value: unknown, position: number): CreateDisk[] {
  if (!Array.isArray(value)) {
    throw new Error(`"vdevs" entry ${position} must be a list of disks`);
  }
  return value.map((entry) => {
    const disk = recordOrNull(entry);
    const name = textOrNull(disk?.['name']);
    const serial = textOrNull(disk?.['serial']);
    if (name === null || serial === null) {
      throw new Error(
        `"vdevs" entry ${position} must hold disks as {"name", "serial"}, each a non-empty string ` +
          'as `disks_list` reports it',
      );
    }
    return { name, serial };
  });
}

function diskNamesOf(args: PoolCreateArgs): string[] {
  return args.vdevs.flat().map((disk) => disk.name);
}

/** A vdev too narrow for its layout and a disk named twice are refused before any read. */
function parsePoolCreateArgs(args: Record<string, unknown>): PoolCreateArgs {
  const name = textOrNull(args['name']);
  if (name === null) throw new Error('"name" is required and must be the new pool\'s name');
  const layout = args['layout'];
  if (typeof layout !== 'string' || !isPoolLayout(layout)) {
    throw new Error(`"layout" is required and must be one of ${Object.keys(LAYOUTS).join(', ')}`);
  }
  const raw = args['vdevs'];
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('"vdevs" is required and must be a non-empty list of vdevs, each a list of disk names');
  }
  const vdevs = raw.map((value, index) => parseDiskList(value, index + 1));
  const { minDisks } = LAYOUTS[layout];
  vdevs.forEach((disks, index) => {
    if (disks.length < minDisks) {
      throw new Error(
        `"vdevs" entry ${index + 1} has ${plural(disks.length, 'disk')}, and a ${layout} vdev needs at least ${minDisks}`,
      );
    }
  });
  const seen = new Set<string>();
  for (const { name: disk } of vdevs.flat()) {
    if (seen.has(disk)) throw new Error(`Disk "${disk}" is named more than once in "vdevs"`);
    seen.add(disk);
  }
  return { name, layout, vdevs };
}

function poolCreateParams(args: PoolCreateArgs): PoolCreateParams {
  const data = args.vdevs.map((disks) => ({ type: args.layout, disks: disks.map((disk) => disk.name) }));
  return [
    {
      name: args.name,
      encryption: false,
      // Non-empty, as the declared tuple requires: `parsePoolCreateArgs` refuses [].
      topology: { data: data as PoolCreateParams[0]['topology']['data'] },
    },
  ];
}

const DISK_CHECK_READS = [
  {
    method: 'disk.query',
    params: [[], { extra: { pools: true } }],
    reads: 'every disk, its serial and the pool it belongs to',
    summary: 'Check each disk still has its serial and belongs to no pool, right before it runs',
  },
  {
    method: 'boot.get_disks',
    params: [],
    reads: "the boot pool's disks",
    summary: 'Check none of the disks is a boot disk, right before it runs',
  },
  {
    method: 'disk.details',
    params: [{ type: 'UNUSED' }],
    reads: 'the disks the system lists as unused, and any exported pool on each',
    summary: 'Check the disks are still unused, right before it runs',
  },
] as const;

function rowsByName(rows: unknown[]): Map<string, Record<string, unknown>> {
  const byName = new Map<string, Record<string, unknown>>();
  for (const value of rows) {
    const row = recordOrNull(value);
    const name = textOrNull(row?.['name']);
    if (row !== null && name !== null) byName.set(name, row);
  }
  return byName;
}

/**
 * Listed as unused is not enough: the list still offers a disk carrying an
 * exported pool, flagged in `exported_zpool` (unconfirmed). A row without the
 * field refuses, so a wrong guess about its name cannot admit a disk.
 */
function detailsRefusal(details: Record<string, unknown> | undefined): string | null {
  if (details === undefined) return 'is not listed as unused by `disk.details`';
  if (!Object.hasOwn(details, 'exported_zpool')) {
    return 'has no `exported_zpool` reported by `disk.details`, so whether it carries an exported pool could not be read';
  }
  const exported = details['exported_zpool'];
  if (exported === null) return null;
  const named = textOrNull(exported);
  return named === null
    ? 'reports an exported pool this tool could not read'
    : `carries exported pool "${named}", which erasing it destroys`;
}

/** Compared exactly: a serial is an identity, not a value to normalise. */
function serialRefusal(disk: CreateDisk, row: Record<string, unknown>): string | null {
  const serial = textOrNull(row['serial']);
  if (serial === null) {
    return `reports no serial, so it cannot be checked to be the disk with serial "${disk.serial}"`;
  }
  return serial === disk.serial
    ? null
    : `has serial "${serial}", not "${disk.serial}": that name now refers to a different disk`;
}

function diskRefusal(
  disk: CreateDisk,
  row: Record<string, unknown> | undefined,
  bootDisks: readonly string[],
  unused: ReadonlyMap<string, Record<string, unknown>>,
): string | null {
  if (row === undefined) return 'is not a disk this system lists; `disks_list` names each disk by `name`';
  const mismatch = serialRefusal(disk, row);
  if (mismatch !== null) return mismatch;
  if (bootDisks.includes(disk.name)) return 'is a disk of the boot pool';
  if (!Object.hasOwn(row, 'pool')) {
    return 'has no pool membership reported, which is not the same as belonging to no pool';
  }
  const pool = row['pool'];
  if (pool !== null) {
    const named = textOrNull(pool);
    return named === null ? 'reports a pool membership this tool could not read' : `belongs to pool "${named}"`;
  }
  return detailsRefusal(unused.get(disk.name));
}

/**
 * Made at plan time and again in `execute`. A read that fails or answers in an
 * unreadable shape refuses: a check defaulting to "free" erases the disk that
 * mattered.
 */
async function checkDisksFree(ctx: ToolContext, disks: CreateDisk[]): Promise<Map<string, DiskIdentity>> {
  const api = ctx.system.client.api;
  let answers: [unknown, unknown, unknown];
  try {
    answers = await Promise.all([
      firstValueFrom(api.query('disk.query', [], { extra: { pools: true } })),
      firstValueFrom(api.call('boot.get_disks', [])),
      firstValueFrom(api.call('disk.details', [{ type: 'UNUSED' }])),
    ]);
  } catch (reason) {
    throw new Error(`Refusing to erase any disk: whether they are free could not be read (${errorText(reason)})`);
  }
  const [rows, boot, details] = answers;
  const bootDisks = strictTextList(boot);
  if (!Array.isArray(rows) || bootDisks === null || !Array.isArray(details)) {
    const unreadable = [
      Array.isArray(rows) ? null : '`disk.query`',
      bootDisks === null ? '`boot.get_disks`' : null,
      Array.isArray(details) ? null : '`disk.details`',
    ].filter((method) => method !== null);
    throw new Error(
      `Refusing to erase any disk: ${unreadable.join(' and ')} answered with something other than a list, ` +
        'so whether the disks are free could not be read',
    );
  }
  const listed = rowsByName(rows);
  const unused = rowsByName(details);
  const refusals: string[] = [];
  const identities = new Map<string, DiskIdentity>();
  for (const disk of disks) {
    const row = listed.get(disk.name);
    const refusal = diskRefusal(disk, row, bootDisks, unused);
    if (refusal !== null) refusals.push(`"${disk.name}" ${refusal}`);
    else {
      identities.set(disk.name, {
        serial: disk.serial,
        model: textOrNull(row?.['model']),
        size: numberOrNull(row?.['size']),
      });
    }
  }
  if (refusals.length > 0) {
    throw new Error(`Refusing to erase any disk, so nothing is created: ${refusals.join('; ')}`);
  }
  return identities;
}

/** Refuses at plan time the names the middleware would refuse. */
async function checkPoolName(ctx: ToolContext, name: string): Promise<void> {
  let accepted: unknown;
  try {
    accepted = await firstValueFrom(ctx.system.client.api.call('pool.validate_name', [name]));
  } catch (reason) {
    throw new Error(`"${name}" is not a pool name the system accepts: ${errorText(reason)}`);
  }
  if (accepted !== true) throw new Error(`The system did not confirm "${name}" as a pool name it accepts`);
  const rows: unknown = await firstValueFrom(
    ctx.system.client.api.query('pool.query', [['name', '=', name]]),
  );
  if (poolRowNamed(rows, name) !== null) throw new Error(`A pool named "${name}" already exists on this system`);
}

function diskNames(disks: readonly string[]): string {
  return disks.map((disk) => `"${disk}"`).join(', ');
}

function diskIdentities(args: PoolCreateArgs, disks: Map<string, DiskIdentity>): string {
  return diskNamesOf(args)
    .map((name) => {
      const disk = disks.get(name);
      const model = disk?.model ?? '(not reported)';
      const size = disk?.size == null ? '(not reported)' : bytesText(disk.size);
      return `"${name}" (serial "${disk?.serial}", model ${model}, size ${size})`;
    })
    .join(', ');
}

function capacitySentence(args: PoolCreateArgs, disks: Map<string, DiskIdentity>): string {
  const total = usableBytes(args, disks);
  if (total === null) {
    const unsized = diskNamesOf(args).filter((disk) => disks.get(disk)?.size == null);
    return `USABLE CAPACITY COULD NOT BE ESTIMATED: ${diskNames(unsized)} reported no size this tool could read.`;
  }
  return (
    `USABLE CAPACITY, ESTIMATED: ${bytesText(total)}. That counts each vdev from its disks' raw sizes ` +
    `— ${LAYOUTS[args.layout].counts} — and subtracts none of ZFS's own overhead (metadata, the space it reserves, ` +
    'RAIDZ padding), so the pool will report less, by an amount not computed here.'
  );
}

function toleranceSentence(args: PoolCreateArgs): string {
  const rule = LAYOUTS[args.layout];
  const each = args.vdevs.map((disks) => rule.tolerates(disks.length));
  const least = Math.min(...each);
  if (least === 0) {
    return 'NO DISK CAN FAIL WITHOUT LOSING DATA: losing any one of them loses the WHOLE POOL and everything on it.';
  }
  if (each.length === 1) {
    return `DISKS THAT CAN FAIL WITHOUT LOSING DATA: any ${least}. One more loses the WHOLE POOL.`;
  }
  const perVdev = each.every((count) => count === least)
    ? `${least} in each vdev`
    : each.map((count, index) => `${count} in vdev ${index + 1}`).join(', ');
  return (
    `DISKS THAT CAN FAIL WITHOUT LOSING DATA: any ${least}. More are survived only where they fail in ` +
    `different vdevs, up to ${perVdev}; one more than that in any one vdev loses the WHOLE POOL.`
  );
}

/** A ceiling on this tool's patience, not an estimate of the job. */
const POOL_CREATE_WATCH_MS = 30_000;
const POOL_CREATE_WATCH_SECONDS = POOL_CREATE_WATCH_MS / 1000;

const POOL_CREATE_SUCCESS_STATES = new Set(['SUCCESS']);

function createSentence(args: PoolCreateArgs, disks: Map<string, DiskIdentity>): string {
  const count = diskNamesOf(args).length;
  const layout = args.vdevs
    .map((vdev, index) => `vdev ${index + 1}: ${vdev.map((disk) => disk.name).join(', ')}`)
    .join('; ');
  return (
    `Create data pool "${args.name}". THIS ERASES EVERYTHING ON ${plural(count, 'DISK').toUpperCase()}: ` +
    `${diskIdentities(args, disks)}. Whatever they hold now is destroyed, and nothing in this catalog or on the ` +
    'system brings it back. Each was read as carrying the serial named, belonging to no pool, not a boot disk, ' +
    'and listed as unused with no exported pool on it when this plan was made, and the same three reads are made ' +
    'again immediately before this call: a disk whose serial no longer matches is refused and nothing is sent. ' +
    `Layout: ${plural(args.vdevs.length, `${args.layout} vdev`)} (${layout}). ` +
    `${capacitySentence(args, disks)} ${toleranceSentence(args)} The pool is created unencrypted, ` +
    'with data vdevs only (no cache, log, special, dedup or spare devices), and with the system\'s ' +
    'own defaults for everything else, which this plan does not state. This starts a background job, ' +
    "followed through the client's own tracking, which reads `core.get_jobs` and changes nothing, for " +
    `at most ${POOL_CREATE_WATCH_SECONDS} seconds. The creation continues if it takes longer.`
  );
}

/** Null where any disk reported no size. */
function usableBytes(args: PoolCreateArgs, disks: Map<string, DiskIdentity>): number | null {
  if (diskNamesOf(args).some((name) => disks.get(name)?.size == null)) return null;
  const rule = LAYOUTS[args.layout];
  return args.vdevs.reduce(
    (sum, vdev) => sum + rule.usable(vdev.map((disk) => disks.get(disk.name)?.size ?? 0)),
    0,
  );
}

function createSummary(args: PoolCreateArgs, identities: Map<string, DiskIdentity>): string {
  const disks = plural(diskNamesOf(args).length, 'disk');
  const layout =
    args.vdevs.length === 1 ? `${args.layout} across ${disks}` : `${args.vdevs.length} ${args.layout} vdevs across ${disks}`;
  const usable = usableBytes(args, identities);
  return `Create pool ${args.name}: ${layout}${usable === null ? '' : `, about ${sizeText(usable)} usable`}`;
}

function createCaution(args: PoolCreateArgs): string {
  const erased = `Erases everything on ${listText(args.vdevs.flat().map((disk) => `${disk.name} (serial ${disk.serial})`))}`;
  const tolerated = Math.min(...args.vdevs.map((disks) => LAYOUTS[args.layout].tolerates(disks.length)));
  return tolerated === 0 ? `${erased}, and losing any one of them loses the whole pool` : erased;
}

function createdPool(row: Record<string, unknown>) {
  return {
    name: textOrNull(row['name']),
    status: textOrNull(row['status']),
    healthy: booleanOrNull(row['healthy']),
    size_bytes: numberOrNull(row['size']),
    allocated_bytes: numberOrNull(row['allocated']),
    free_bytes: numberOrNull(row['free']),
    vdevs: vdevsOf(row['topology']),
  };
}

const POOL_CREATE_GUIDANCE =
  '`pool` is the pool READ WHEN THE WATCH ENDS, as the system created it: `storage_pool_status`\'s ' +
  'name, status, healthy and byte fields, and `vdevs` exactly as `storage_pool_topology` reports ' +
  'them; whether its feature flags are current is `storage_pool_status`\'s to read. `pool_lookup` is ' +
  '`FOUND` where that read listed the pool, `NOT_FOUND` where it completed and did not, and ' +
  '`UNREADABLE` where it failed, with `pool_read_error` saying why; `pool` is null under the last ' +
  'two, which is this tool being unable to say and not the creation having failed — a creation ' +
  'still running is not listed yet, and its disks may already have been erased. `ended` is whether ' +
  'the job was ESTABLISHED to have reached a state it will not move out of; FALSE MEANS NOTHING WAS ' +
  'ESTABLISHED AND IS NOT ONE ANSWER — the job is still going, or following it failed, or it ' +
  'reached a state the client does not treat as final, or no job was seen at all. `succeeded` is ' +
  'true where the job ENDED in `SUCCESS`, false where it ENDED in any other state, and null wherever ' +
  '`ended` is false. `job_state` is the state the system last reported; `error` the text the job ' +
  'recorded, which is where a refusal says why; `finished_at` when the job ended, as ISO 8601 UTC, ' +
  'only where `ended` is true. `job_id` comes from the job event that named this request and is ' +
  'null where none was seen within the watch, WHICH DOES NOT MEAN NOTHING STARTED; ' +
  '`tasks_recent_runs` with it follows the job afterwards. `watched_seconds` is the ceiling that ' +
  'applied, not how long the watch lasted. ' +
  WATCH_ERROR_GUIDANCE;

export const poolCreate: MutatingTool = {
  name: 'pool_create',
  description:
    'Creates one ZFS data pool on this TrueNAS system from disks that belong to no pool. IT ERASES ' +
    'EVERYTHING ON EVERY DISK IT IS GIVEN, and nothing undoes that. Two-phase: called without a ' +
    'confirmation_token it returns a plan for user approval; called with one it creates the pool. ' +
    '`name` is the new pool\'s name; one the system does not accept or a pool already has fails the ' +
    'plan. `layout` is the type of every data vdev — `MIRROR`, `RAIDZ1`, `RAIDZ2`, `RAIDZ3` or ' +
    '`STRIPE` (no redundancy: losing any disk loses the pool) — and `vdevs` lists each vdev\'s disks ' +
    'by `name` AND `serial` from `disks_list`, e.g. [[{"name":"sdb","serial":"ZA1"},' +
    '{"name":"sdc","serial":"ZA2"}]] for one mirror. A vdev with fewer disks than its layout needs ' +
    '(2 for a mirror, 3, 4 and 5 for RAIDZ1-3) and a disk named twice are refused. EVERY DISK IS ' +
    'CHECKED AT PLAN TIME AND AGAIN IMMEDIATELY BEFORE THE CALL, and refused where the system does ' +
    'not list it, reports another serial or none under that name, reports it in a pool or reports no ' +
    'membership, lists it as a boot-pool disk, or does not list it as unused with no EXPORTED pool on ' +
    'it; a read that fails refuses every disk. The field naming an exported pool is (unconfirmed), and ' +
    'a disk reported without it is refused. The plan names every disk it will erase, with ' +
    'its serial, model and size, and states the ' +
    'estimated usable capacity and how many disks can fail without losing data. dRAID, encryption ' +
    'and cache, log, special, dedup or spare vdevs are not offered; the pool takes the system\'s ' +
    'defaults otherwise. `destructiveness` is `irreversible`, an exception the destructive-action ' +
    'policy admits explicitly. THE RESULT IS ABOUT THE MOMENT THE ' +
    `WATCH ENDED: this tool follows the job for at most ${POOL_CREATE_WATCH_SECONDS} seconds, then ` +
    'reads the pool and returns. A failure BEFORE anything was seen of the job fails this call, and ' +
    'even then the disks MAY HAVE BEEN ERASED: read `storage_pool_status` and `disks_list` rather ' +
    'than assuming nothing happened.',
  resultGuidance: POOL_CREATE_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'The new pool\'s name.' },
      layout: {
        type: 'string',
        enum: Object.keys(LAYOUTS),
        description: 'The type of every data vdev. `STRIPE` has no redundancy at all.',
      },
      vdevs: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'The disk\'s `name` in `disks_list`, e.g. "sdb".' },
              serial: {
                type: 'string',
                description: 'The disk\'s `serial` in `disks_list`; a disk reporting another is refused.',
              },
            },
            required: ['name', 'serial'],
          },
        },
        description:
          'Each data vdev\'s disks, by `name` and `serial` as `disks_list` reports them. EVERY DISK NAMED IS ERASED.',
      },
    },
    required: ['name', 'layout', 'vdevs'],
  },
  requiredRole: Role.Full,
  mutating: true,
  // Admitted by identity in `catalog/catalog.ts` as one of the policy's exceptions.
  destructiveness: 'irreversible',
  // A disk name means a different disk on every system.
  singleSystem: true,
  normalizeArgs(rawArgs) {
    const { name, layout, vdevs } = parsePoolCreateArgs(rawArgs);
    return { name, layout, vdevs };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const args = parsePoolCreateArgs(rawArgs);
    await checkPoolName(ctx, args.name);
    const disks = await checkDisksFree(ctx, args.vdevs.flat());
    const reads: PlanStep[] = DISK_CHECK_READS.map(({ method, params, reads, summary }) => ({
      method,
      params,
      description:
        `Read ${reads}, immediately before the call, to check every disk again. Changes nothing. A disk that no ` +
        'longer passes, or a read that fails, refuses the call and nothing is sent.',
      summary,
      kind: 'check',
    }));
    return [
      ...reads,
      {
        method: 'pool.create',
        params: poolCreateParams(args),
        description: createSentence(args, disks),
        summary: createSummary(args, disks),
        caution: createCaution(args),
        kind: 'change',
      },
      {
        method: 'pool.query',
        params: queryParams([['name', '=', args.name]]),
        description:
          `Read pool "${args.name}" WHEN THE WATCH ABOVE ENDS — up to ${POOL_CREATE_WATCH_SECONDS} ` +
          'seconds after the call — to report the pool as the system created it. Changes nothing.',
        summary: `Check pool ${args.name} once it is created`,
        kind: 'check',
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const args = parsePoolCreateArgs(rawArgs);
    // Not caught: a disk that no longer passes is refused before anything is sent.
    await checkDisksFree(ctx, args.vdevs.flat());
    const api = ctx.system.client.api;
    const job = await watchJob(api, api.callAndGetJobId('pool.create', poolCreateParams(args)), {
      watchMs: POOL_CREATE_WATCH_MS,
      successStates: POOL_CREATE_SUCCESS_STATES,
    });
    const read = await readPoolAfterWatch(ctx, args.name);
    return {
      name: args.name,
      layout: args.layout,
      vdevs: args.vdevs,
      pool_lookup: read.lookup,
      pool_read_error: read.error,
      pool: read.row === null ? null : createdPool(read.row),
      watched_seconds: POOL_CREATE_WATCH_SECONDS,
      ...job,
    };
  },
};
