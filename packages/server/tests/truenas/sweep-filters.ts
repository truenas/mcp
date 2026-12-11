import { isRow, rows, type Row } from './sweep';

/**
 * The read-only tools' optional filters, each sent once more after the sweep
 * has called its tool bare (read-only.spec.ts), and checked without a system
 * in sweep.spec.ts. A case reads its arguments from the values of the tools
 * that passed, often the same tool's bare answer, so the check can say what
 * the filter must leave out or keep, e.g. a `since` just after the oldest
 * event the bare call listed leaves that event out. A case that expects what
 * the bare call listed also sends that call's window, which otherwise trails
 * each call's clock.
 *
 * Two arguments are sent by the journeys that make what they filter on:
 * app_logs's `container` (apps.spec.ts) and snapshots_list's
 * `report_scheduled_removal` (snapshot-task.spec.ts).
 */

export interface FilterCase {
  tool: string;
  /** The optional arguments it exercises, which name the case. */
  sends: string[];
  /** The tools whose sweep values it reads; it skips unless each passed. */
  reads: string[];
  /** The arguments to call with, or why it is skipped. */
  args(passed: ReadonlyMap<string, unknown>, now: number): { args: Row } | { skip: string };
  /** Why the value shows the filter did not take effect, or null. */
  check(value: unknown, args: Row, passed: ReadonlyMap<string, unknown>): string | null;
}

const HOUR_MS = 3_600_000;

/** An ISO timestamp's epoch milliseconds, or null. */
function millis(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** The earliest readable `field` among the rows, with its row. */
function earliest(list: Row[], field: string): { row: Row; ms: number } | null {
  let found: { row: Row; ms: number } | null = null;
  for (const row of list) {
    const ms = millis(row[field]);
    if (ms !== null && (found === null || ms < found.ms)) found = { row, ms };
  }
  return found;
}

/** The first row breaking `rule`, as JSON, or null. */
function breaking(list: Row[], rule: (row: Row) => boolean): string | null {
  const row = list.find((entry) => !rule(entry));
  return row === undefined ? null : JSON.stringify(row);
}

function sweptValue(passed: ReadonlyMap<string, unknown>, tool: string): unknown {
  return passed.get(tool);
}

// The states tasks_recent_runs treats as not failed, and as ended.
const NOT_FAILED = new Set(['SUCCESS', 'FINISHED', 'RUNNING', 'WAITING', 'PENDING', 'HOLD', 'LOCKED']);
const ENDED = new Set(['SUCCESS', 'FAILED', 'ABORTED', 'ERROR', 'FINISHED']);

const audit: FilterCase[] = [
  {
    tool: 'audit_log_query',
    sends: ['since'],
    reads: ['audit_log_query'],
    // Just after the oldest event the bare call listed, or an hour ago.
    args: (passed, now) => {
      const oldest = earliest(rows(sweptValue(passed, 'audit_log_query'), 'entries'), 'timestamp');
      return { args: { since: iso(oldest === null ? now - HOUR_MS : oldest.ms + 1) } };
    },
    check: (value, args) => {
      if (!isRow(value) || value['since'] !== args['since']) {
        return `it reports the bound ${JSON.stringify(isRow(value) ? value['since'] : value)}, not ${String(args['since'])}`;
      }
      const since = millis(args['since']) ?? 0;
      const early = breaking(rows(value, 'entries'), (row) => (millis(row['timestamp']) ?? since) >= since);
      return early === null ? null : `an entry from before ${String(args['since'])}: ${early}`;
    },
  },
  {
    tool: 'audit_log_query',
    sends: ['user', 'service'],
    reads: ['audit_log_query'],
    // A pair the bare call listed, so the filtered call has something to keep,
    // over the window the bare call reported, so no listed entry ages out of it.
    args: (passed) => {
      const swept = sweptValue(passed, 'audit_log_query');
      const seen = rows(swept, 'entries').find(
        (row) => typeof row['user'] === 'string' && row['user'] !== '' && typeof row['service'] === 'string' && row['service'] !== '',
      );
      const pair = seen ? { user: seen['user'], service: seen['service'] } : { user: 'root', service: 'MIDDLEWARE' };
      const since = isRow(swept) && typeof swept['since'] === 'string' ? { since: swept['since'] } : {};
      return { args: { ...pair, ...since } };
    },
    check: (value, args, passed) => {
      const entries = rows(value, 'entries');
      const other = breaking(entries, (row) => row['user'] === args['user'] && row['service'] === args['service']);
      if (other !== null) return `an entry of another user or service: ${other}`;
      const listed = rows(sweptValue(passed, 'audit_log_query'), 'entries').some(
        (row) => row['user'] === args['user'] && row['service'] === args['service'],
      );
      return listed && entries.length === 0 ? 'no entry, though the bare call listed one of this user and service' : null;
    },
  },
];

const tasks: FilterCase[] = [
  {
    tool: 'tasks_recent_runs',
    sends: ['failed_only'],
    reads: ['tasks_recent_runs'],
    // Bounded at the earliest start the bare call listed: the default window
    // trails each call's own clock, so a run near its edge would age out.
    args: (passed) => {
      const oldest = earliest(rows(sweptValue(passed, 'tasks_recent_runs')), 'started_at');
      return { args: oldest === null ? { failed_only: true } : { failed_only: true, since: iso(oldest.ms) } };
    },
    check: (value, _args, passed) => {
      const runs = rows(value);
      const fine = breaking(runs, (row) => typeof row['state'] !== 'string' || !NOT_FAILED.has(row['state']));
      if (fine !== null) return `a run that did not fail: ${fine}`;
      const ids = new Set(runs.map((row) => row['id']));
      const missing = rows(sweptValue(passed, 'tasks_recent_runs')).find(
        (row) => typeof row['state'] === 'string' && ENDED.has(row['state']) && !NOT_FAILED.has(row['state']) && !ids.has(row['id']),
      );
      return missing === undefined ? null : `a failed run the bare call listed is missing: ${JSON.stringify(missing)}`;
    },
  },
  {
    tool: 'tasks_recent_runs',
    sends: ['running_only'],
    reads: ['tasks_recent_runs'],
    args: () => ({ args: { running_only: true } }),
    check: (value) => {
      const ended = breaking(rows(value), (row) => typeof row['state'] !== 'string' || !ENDED.has(row['state']));
      return ended === null ? null : `a run that has ended: ${ended}`;
    },
  },
  {
    tool: 'tasks_recent_runs',
    sends: ['since'],
    reads: ['tasks_recent_runs'],
    // Just after the earliest start the bare call listed, which drops that run.
    args: (passed, now) => {
      const oldest = earliest(rows(sweptValue(passed, 'tasks_recent_runs')), 'started_at');
      return { args: { since: iso(oldest === null ? now - HOUR_MS : oldest.ms + 1) } };
    },
    check: (value, args, passed) => {
      const since = millis(args['since']) ?? 0;
      const runs = rows(value);
      const early = breaking(runs, (row) => (millis(row['started_at']) ?? since) >= since);
      if (early !== null) return `a run started before ${String(args['since'])}: ${early}`;
      const oldest = earliest(rows(sweptValue(passed, 'tasks_recent_runs')), 'started_at');
      const kept = oldest !== null && oldest.ms < since && runs.some((row) => row['id'] === oldest.row['id']);
      return kept ? `the run the bound leaves out is listed: ${JSON.stringify(oldest.row)}` : null;
    },
  },
];

/** The rows' `field` values that are numbers. */
function numbers(list: Row[], field: string): number[] {
  return list.map((row) => row[field]).filter((n): n is number => typeof n === 'number');
}

const certificates: FilterCase = {
  tool: 'certificates_list',
  sends: ['expiring_within_days'],
  reads: ['certificates_list'],
  // The soonest expiry the bare call listed: that certificate stays, later ones go.
  args: (passed) => {
    const days = numbers(rows(sweptValue(passed, 'certificates_list')), 'days_until_expiry');
    return { args: { expiring_within_days: days.length === 0 ? 30 : Math.min(...days) } };
  },
  check: (value, args, passed) => {
    const within = args['expiring_within_days'] as number;
    const listed = rows(value);
    const later = breaking(listed, (row) => typeof row['days_until_expiry'] === 'number' && row['days_until_expiry'] <= within);
    if (later !== null) return `a certificate expiring after ${within} days: ${later}`;
    const names = new Set(listed.map((row) => row['name']));
    const missing = rows(sweptValue(passed, 'certificates_list')).find(
      (row) => typeof row['days_until_expiry'] === 'number' && row['days_until_expiry'] <= within && !names.has(row['name']),
    );
    return missing === undefined ? null : `a certificate within ${within} days is missing: ${JSON.stringify(missing)}`;
  },
};

/**
 * A range two hours long ending an hour ago, which each reporting tool echoes;
 * the two that bucket their samples split it into twelve of ten minutes.
 */
function reportingRange(tool: string, buckets: boolean): FilterCase {
  return {
    tool,
    sends: ['start', 'end'],
    reads: [tool],
    args: (_passed, now) => ({ args: { start: iso(now - 3 * HOUR_MS), end: iso(now - HOUR_MS) } }),
    check: (value, args) => {
      if (!isRow(value)) return `not an object: ${JSON.stringify(value)}`;
      const bucket = buckets ? { bucket_seconds: value['bucket_seconds'] } : {};
      const range = { start: value['start'], end: value['end'], ...bucket };
      const asked = { start: args['start'], end: args['end'], ...(buckets ? { bucket_seconds: 600 } : {}) };
      return JSON.stringify(range) === JSON.stringify(asked)
        ? null
        : `it reports ${JSON.stringify(range)}, not ${JSON.stringify(asked)}`;
    },
  };
}

const disks: FilterCase = {
  tool: 'disks_temperature',
  sends: ['disks', 'history_days'],
  reads: ['disks_temperature'],
  args: (passed) => {
    const swept = sweptValue(passed, 'disks_temperature');
    const name = rows(swept, 'disks').find((row) => typeof row['name'] === 'string')?.['name'];
    return name === undefined
      ? { skip: 'the system has no disk to read: disks_temperature reported none' }
      : { args: { disks: [name], history_days: 2 } };
  },
  check: (value, args) => {
    if (!isRow(value) || !Array.isArray(value['disks'])) return `no disks: ${JSON.stringify(value)}`;
    const names = rows(value, 'disks').map((row) => row['name']);
    if (JSON.stringify(names) !== JSON.stringify(args['disks'])) {
      return `it reports disks ${JSON.stringify(names)}, not ${JSON.stringify(args['disks'])}`;
    }
    const history = isRow(value['history']) ? value['history']['days'] : null;
    return history === 2 ? null : `it reports history ${JSON.stringify(value['history'])}, not 2 days`;
  },
};

const snapshots: FilterCase = {
  tool: 'snapshots_list',
  sends: ['limit'],
  reads: ['snapshots_list'],
  args: () => ({ args: { limit: 1 } }),
  check: (value, _args, passed) => {
    if (!isRow(value) || value['limit'] !== 1) return `the limit applied is not 1: ${JSON.stringify(value)}`;
    const listed = rows(value, 'snapshots');
    const swept = rows(sweptValue(passed, 'snapshots_list'), 'snapshots');
    if (listed.length > 1) return `${listed.length} snapshots, past the limit of 1`;
    if (swept.length <= 1) return null;
    // Past the read ceiling `total` is null, with `truncated` saying why.
    const total = value['total'];
    const counted = typeof total === 'number' ? total >= swept.length : value['truncated'] === true;
    if (listed.length !== 1 || !counted) {
      return `the bare call listed ${swept.length}, so one is listed and total is at least that; got ${listed.length} and ${String(total)}`;
    }
    // The bound is applied after the newest-first sort, so the one listed is
    // no older than the bare call's first; a snapshot taken since may be newer.
    // Compared by time: snapshots taken together tie.
    const created = Date.parse(String(listed[0]['created']));
    const newest = Date.parse(String(swept[0]['created']));
    return Number.isNaN(newest) || created >= newest
      ? null
      : `the one listed was created ${String(listed[0]['created'])}, before the newest, ${String(swept[0]['created'])}`;
  },
};

const catalog: FilterCase = {
  tool: 'app_catalog_details',
  sends: ['apps', 'train'],
  reads: ['app_catalog_details'],
  // An app and train the sweep's search matched; the app may be in other trains too.
  args: (passed) => {
    const match = rows(sweptValue(passed, 'app_catalog_details'), 'matches').find(
      (row) => typeof row['app'] === 'string' && typeof row['train'] === 'string',
    );
    return match === undefined
      ? { skip: "the catalog matched no app for the sweep's search" }
      : { args: { apps: [match['app']], train: match['train'] } };
  },
  check: (value, args) => {
    const entries = rows(value, 'entries');
    const [app] = args['apps'] as string[];
    if (entries.length === 0) return `no entry for ${String(app)}: ${JSON.stringify(value)}`;
    const other = breaking(entries, (row) => row['app'] === app && row['train'] === args['train']);
    return other === null ? null : `an entry of another app or train: ${other}`;
  },
};

const PERCENTS = ['quota_used_percent', 'refquota_used_percent'];

/** Whether a quota report row reaches the threshold, as the tool keeps it. */
function reaches(row: Row, threshold: number): boolean {
  return PERCENTS.some((field) => typeof row[field] === 'number' && row[field] >= threshold);
}

const quotas: FilterCase = {
  tool: 'datasets_quota_report',
  sends: ['threshold_percent'],
  reads: ['datasets_quota_report'],
  // 0 keeps every dataset with a quota or refquota and drops every one without.
  args: () => ({ args: { threshold_percent: 0 } }),
  check: (value, _args, passed) => {
    const listed = rows(value);
    const below = breaking(listed, (row) => reaches(row, 0));
    if (below !== null) return `a dataset with no quota in use: ${below}`;
    const ids = new Set(listed.map((row) => row['id']));
    const missing = rows(sweptValue(passed, 'datasets_quota_report')).find((row) => reaches(row, 0) && !ids.has(row['id']));
    return missing === undefined ? null : `a dataset with a quota is missing: ${JSON.stringify(missing)}`;
  },
};

/** The first dataset with a child, and its first child, from storage_list_datasets. */
function parentOf(passed: ReadonlyMap<string, unknown>): { dataset: string; child: string | null } | null {
  const ids = rows(sweptValue(passed, 'storage_list_datasets'))
    .map((row) => row['id'])
    .filter((id): id is string => typeof id === 'string');
  for (const id of ids) {
    const children = ids.filter((other) => other.startsWith(`${id}/`)).sort((a, b) => a.localeCompare(b));
    if (children.length > 0) return { dataset: id, child: children[0] ?? null };
  }
  return ids[0] === undefined ? null : { dataset: ids[0], child: null };
}

const permissions: FilterCase = {
  tool: 'dataset_permissions',
  sends: ['include_children'],
  reads: ['dataset_permissions', 'storage_list_datasets'],
  args: (passed) => {
    const parent = parentOf(passed);
    return parent === null
      ? { skip: 'the system has no dataset to read: storage_list_datasets reported none' }
      : { args: { dataset: parent.dataset, include_children: true } };
  },
  check: (value, args, passed) => {
    if (!isRow(value) || !Array.isArray(value['children'])) return `no children list: ${JSON.stringify(value)}`;
    const ids = rows(value, 'children').map((row) => row['id']);
    const prefix = `${String(args['dataset'])}/`;
    const stranger = ids.find((id) => typeof id !== 'string' || !id.startsWith(prefix));
    if (stranger !== undefined) return `a child not under ${String(args['dataset'])}: ${JSON.stringify(stranger)}`;
    const child = parentOf(passed)?.child ?? null;
    return child === null || ids.includes(child) ? null : `its child ${child} is missing: ${JSON.stringify(ids)}`;
  },
};

export const FILTER_CASES: FilterCase[] = [
  ...audit,
  ...tasks,
  certificates,
  reportingRange('reporting_utilisation', true),
  reportingRange('reporting_disk_io', true),
  reportingRange('reporting_space_trends', false),
  disks,
  snapshots,
  catalog,
  quotas,
  permissions,
];

/** The case's name in the run and in the summary. */
export function filterCaseName(entry: FilterCase): string {
  return `${entry.tool} with ${entry.sends.join(', ')}`;
}

/** The arguments to call a case with, or why it is skipped. */
export function filterArguments(
  entry: FilterCase,
  passed: ReadonlyMap<string, unknown>,
  now: number,
): { args: Row } | { skip: string } {
  const missing = entry.reads.find((tool) => !passed.has(tool));
  if (missing !== undefined) {
    return { skip: `it reads the sweep's ${missing}, which did not pass` };
  }
  return entry.args(passed, now);
}
