/**
 * Guards, constants and the job watch shared by the tool families.
 *
 * A declared payload type is a claim about what the middleware sends, not the
 * value received, so tools still narrow every field through these guards.
 * Internal: not a family, and must not be exported from `src/index.ts`. A
 * family's own vocabulary (a limit's default, a state list, a field name) stays
 * in its file and is passed in.
 */

import type { TrueNasApiClient } from '@truenas/api-client';
import {
  catchError,
  EMPTY,
  firstValueFrom,
  lastValueFrom,
  Observable,
  switchMap,
  takeUntil,
  tap,
  throwError,
  timer,
} from 'rxjs';
import type { ApiSurface, PlanStep, SystemHandle } from '@/catalog/tool';

/** A non-empty string, or null. `''` from the middleware is read as no value. */
export function textOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** A finite number, or null. `NaN` and the infinities would propagate through arithmetic. */
export function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function booleanOrNull(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

/** A non-null, non-array object, or null. */
export function recordOrNull(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/**
 * The non-empty strings of a list, dropping unreadable entries; null where the
 * field was not a list. Use only where a shorter list understates a fact;
 * where it would make a claim, use {@link strictTextList}.
 */
export function textList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.flatMap((entry) => {
    const text = textOrNull(entry);
    return text === null ? [] : [text];
  });
}

/**
 * All of a list's names or null: null where any entry is unreadable. For lists
 * where one entry fewer would make a claim (a ruleset requiring less, a share
 * not audited). An empty list is returned as itself.
 */
export function strictTextList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const names: string[] = [];
  for (const entry of value) {
    const name = textOrNull(entry);
    if (name === null) return null;
    names.push(name);
  }
  return names;
}

/** {@link strictTextList} for numeric ids: a group list one id short understates an account's authority. */
export function idList(value: unknown): number[] | null {
  if (!Array.isArray(value)) return null;
  const ids: number[] = [];
  for (const entry of value) {
    const id = numberOrNull(entry);
    if (id === null) return null;
    ids.push(id);
  }
  return ids;
}

/**
 * The record's keys that are not in `reported`, sorted; names only, never
 * values.
 *
 * `reported` must be the keys that actually produced a value, not the
 * allowlist: a looked-for key whose value a guard rejected belongs here too,
 * or the list would claim everything was reported beside a null field.
 */
export function unreportedKeys(
  record: Record<string, unknown>,
  reported: readonly string[],
): string[] {
  return Object.keys(record)
    .filter((key) => !reported.includes(key))
    .sort();
}

export const NO_REASON = 'the system reported no reason';

/** Stated rather than dropped, so a plan never reads as a row without the label. */
export const NONE_REPORTED = '(the system reported none)';

/**
 * Why a call failed, in words, never empty. Reads an `Error`, a string, and the
 * client's `{ reason }` and `{ message }` error objects.
 *
 * NEVER READ `cause`: it is a credential boundary. `FileContentError` puts the
 * adapter's message, which can name the minted download URL and its auth
 * token, on `cause`. This text reaches tool results, and an error message is
 * recorded in the audit trail.
 */
export function errorText(reason: unknown): string {
  if (reason instanceof Error) return textOrNull(reason.message) ?? NO_REASON;
  if (typeof reason === 'object' && reason !== null) {
    const carrier = reason as Record<string, unknown>;
    return textOrNull(carrier['reason']) ?? textOrNull(carrier['message']) ?? NO_REASON;
  }
  return textOrNull(reason) ?? NO_REASON;
}

/** Whether a call failed because the path is absent: an `errname` of ENOENT, never guessed from a message. */
export function isNotFound(reason: unknown): boolean {
  return recordOrNull(reason)?.['errname'] === 'ENOENT';
}

/** JSON-RPC's code for an absent method. */
const METHOD_NOT_FOUND = -32601;

const NO_SUCH_METHOD = 'ENOMETHOD';

/**
 * Whether a rejection says the system has no such method, as opposed to one
 * it refused to run. Matches only `-32601` and `ENOMETHOD`, never looser text
 * like "not found", which is also what a missing id says. The client's
 * `TrueNasApiError` exposes `code` and `errname` as getters, so an `Error` is
 * read as a carrier object, not by its message.
 */
export function isMissingMethod(reason: unknown): boolean {
  if (typeof reason !== 'object' || reason === null) return namesMissingMethod(reason);
  const carrier = reason as Record<string, unknown>;
  if (carrier['code'] === METHOD_NOT_FOUND) return true;
  if (carrier['errname'] === NO_SUCH_METHOD) return true;
  if (namesMissingMethod(carrier['reason']) || namesMissingMethod(carrier['message'])) return true;
  const data = carrier['data'];
  return typeof data === 'object' && data !== null && isMissingMethod(data);
}

function namesMissingMethod(text: unknown): boolean {
  return typeof text === 'string' && text.includes(NO_SUCH_METHOD);
}

type IncusInstance = ApiSurface['call']['virt.instance.query']['entity'];

/**
 * The legacy incus VMs, which only v25.10 still carries. A system without
 * `virt.instance.query` (v27+) has no incus stack, so that
 * rejection reads as none; any other is thrown. Rows are re-checked because an
 * unrecognised filter is dropped, which would let containers through.
 */
export async function incusVms(system: SystemHandle): Promise<IncusInstance[]> {
  try {
    const rows = await firstValueFrom(
      // Inline: a hoisted const widens and fails the filter tuple type.
      system.client.api.query('virt.instance.query', [['type', '=', 'VM']]),
    );
    return rows.filter((row) => row.type === 'VM');
  } catch (reason) {
    if (isMissingMethod(reason)) return [];
    throw reason;
  }
}

/**
 * Whether `got` matches `wanted` on every key of `wanted`: false on any
 * definite mismatch, null where none mismatches but a value was unread on
 * either side, true only where all were read and agree. Pass only the fields
 * the request sent.
 */
export function agreement(
  wanted: Record<string, string | number | boolean | null | undefined>,
  got: Record<string, string | number | boolean | null | undefined>,
): boolean | null {
  let unread = false;
  for (const key of Object.keys(wanted)) {
    const want = wanted[key] ?? null;
    const have = got[key] ?? null;
    if (want === null || have === null) {
      unread = true;
    } else if (want !== have) {
      return false;
    }
  }
  return unread ? null : true;
}

/** Refuses API arguments a tool does not accept, rather than dropping them where a caller would think them applied. */
export function refuseArgs(args: Record<string, unknown>, keys: readonly string[], why: string): void {
  for (const key of keys) {
    if (args[key] !== undefined) throw new Error(`"${key}" is not accepted by this tool: ${why}`);
  }
}

/** The `id` argument as a whole number. `where` is appended to the refusal to say where ids come from. */
export function requiredId(raw: unknown, where?: string): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    throw new Error(`"id" is required and must be a whole number${where === undefined ? '' : where}`);
  }
  return raw;
}

export function notAList(noun: string): string {
  return `the system answered with something other than a list of ${noun}`;
}

export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

const BYTE_UNITS = ['KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB'];

/**
 * A byte count for a plan's `description`: the exact number sent, then binary
 * units, marked "about" where rounding changed it.
 */
export function bytesText(bytes: number): string {
  const exact = `${bytes} ${bytes === 1 ? 'byte' : 'bytes'}`;
  if (bytes < 1024) return exact;
  let value = bytes;
  let unit = -1;
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const rounded = Number(value.toFixed(2));
  const approximate = rounded * 1024 ** (unit + 1) === bytes ? '' : 'about ';
  return `${exact} (${approximate}${rounded} ${BYTE_UNITS[unit]})`;
}

/** A byte count for a plan step's `summary`: binary units only, whole from 10 up. */
export function sizeText(bytes: number): string {
  if (bytes < 1024) return plural(bytes, 'byte');
  let value = bytes;
  let unit = -1;
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 ? Math.round(value) : Number(value.toFixed(1))} ${BYTE_UNITS[unit]}`;
}

/** `a`, `a and b`, `a, b and c`. */
export function listText(names: readonly string[]): string {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** ZFS's dataset-name character set. */
export const DATASET_NAME_CHARS = /^[A-Za-z0-9_.: -]+$/;

/**
 * Names TrueNAS keeps for its own datasets directly under a pool (the apps
 * dataset under all its spellings, and the system dataset). Add a name here,
 * never to a tool. `pool.dataset.update` does not refuse these, so the tools
 * refuse them.
 */
export const RESERVED_DATASET_NAMES: readonly string[] = ['.ix-apps', 'ix-apps', 'ix-applications', '.system'];

/**
 * Refuses a name for a new dataset or zvol unless it is a full name under a
 * parent with no empty part, and its last part is ZFS-legal, not `.`/`..` and
 * not reserved. Returns the last part.
 */
export function checkNewDatasetName(name: string, kind: 'dataset' | 'zvol', example: string): string {
  const segments = name.split('/');
  if (segments.length < 2 || segments.includes('')) {
    throw new Error(
      `"${name}" is not a ${kind} name under a parent: write the parent's full name, a slash and the new name, ` +
        `with no empty part, such as "${example}"`,
    );
  }
  const leaf = segments[segments.length - 1] as string;
  if (!DATASET_NAME_CHARS.test(leaf)) {
    throw new Error(
      `"${leaf}" has a character ZFS does not accept in a dataset name; it accepts letters, digits, "_", "-", ` +
        '".", ":" and space',
    );
  }
  if (leaf === '.' || leaf === '..') {
    throw new Error(`"${leaf}" names a directory, not a dataset, and ZFS does not accept it as a dataset name`);
  }
  if (RESERVED_DATASET_NAMES.includes(leaf)) {
    throw new Error(`"${leaf}" is a name TrueNAS reserves for its own datasets, so this tool does not use it`);
  }
  return leaf;
}

/**
 * Whether a path is absolute with no empty, `.` or `..` segment and no
 * trailing slash. Paths compared as strings need this: `/mnt//` is `/mnt`, and
 * `/mnt/tank/../x` is not inside `tank`.
 */
export function isPlainPath(path: string): boolean {
  return path.startsWith('/') && !path.slice(1).split('/').some((s) => s === '' || s === '.' || s === '..');
}

/** An absolute-path argument, refused unless {@link isPlainPath} holds. */
export function plainPathArg(raw: unknown, name: string, example: string): string {
  if (typeof raw !== 'string' || !raw.startsWith('/')) {
    throw new Error(`"${name}" must be an absolute path, such as "${example}"`);
  }
  if (!isPlainPath(raw)) {
    throw new Error(`"${name}" must be written plainly: no empty, "." or ".." segment and no trailing slash`);
  }
  return raw;
}

/**
 * The largest instant `Date` accepts, in epoch milliseconds. Beyond it
 * `toISOString()` throws, so bound middleware times against it first.
 */
export const MAX_TIME_MS = 8.64e15;

/** The middleware's `{ "$date": <epoch ms> }` envelope, with `$date` left untyped to be read. */
export interface MiddlewareDate {
  $date?: unknown;
}

/**
 * Epoch milliseconds from a `$date` envelope or a bare number, bounded by
 * {@link MAX_TIME_MS}; null otherwise. Formatted strings are not parsed: a
 * wrong timezone guess is off by hours. Which job states count as ended or
 * successful is each family's own and not here.
 */
export function jobMillis(value: unknown): number | null {
  const raw = typeof value === 'object' && value !== null ? (value as MiddlewareDate).$date : value;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  return Math.abs(raw) <= MAX_TIME_MS ? raw : null;
}

/**
 * Epoch milliseconds from a `$date` envelope alone, bounded as in
 * {@link jobMillis}. A string is not parsed and a bare number names no unit,
 * so either is null, like a malformed envelope.
 */
export function envelopeMillis(value: unknown): number | null {
  return recordOrNull(value) === null ? null : jobMillis(value);
}

export function isoOrNull(millis: number | null): string | null {
  return millis === null ? null : new Date(millis).toISOString();
}

/**
 * `2026-08-29`, optionally with a time (`T` or space), fraction and zone.
 * Groups: year, month, day, hour, minute, second, fraction, zone.
 */
const TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(Z|[+-]\d{2}:\d{2})?)?$/;

/**
 * Epoch milliseconds for a {@link TIMESTAMP}, or null where it is malformed or
 * names no real instant. No zone means UTC. Built from components rather than
 * `Date.parse`, which reads a zoneless `2026-08-29 09:00:00` as local time.
 * The result is checked against its components because `Date.UTC` rolls over
 * (`2026-02-30` becomes 2 March).
 */
export function timestampMillis(text: string): number | null {
  const match = TIMESTAMP.exec(text);
  if (match === null) return null;
  const [, year, month, day, hour, minute, second, fraction, zone] = match;
  // Digits past milliseconds are truncated, not rounded.
  const millis = fraction === undefined ? 0 : Number(fraction.slice(0, 3).padEnd(3, '0'));
  const at = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    hour === undefined ? 0 : Number(hour),
    minute === undefined ? 0 : Number(minute),
    second === undefined ? 0 : Number(second),
    millis,
  );
  const composed = new Date(at);
  if (
    composed.getUTCFullYear() !== Number(year) ||
    composed.getUTCMonth() !== Number(month) - 1 ||
    composed.getUTCDate() !== Number(day) ||
    (hour !== undefined && composed.getUTCHours() !== Number(hour)) ||
    (minute !== undefined && composed.getUTCMinutes() !== Number(minute)) ||
    (second !== undefined && composed.getUTCSeconds() !== Number(second))
  ) {
    return null;
  }
  if (zone === undefined || zone === 'Z') return at;
  const zoneHours = Number(zone.slice(1, 3));
  const zoneMinutes = Number(zone.slice(4, 6));
  if (zoneHours > 23 || zoneMinutes > 59) return null;
  // Ahead of UTC is earlier in UTC, so the offset is subtracted.
  const offset = (zoneHours * 60 + zoneMinutes) * 60_000;
  return zone.startsWith('-') ? at + offset : at - offset;
}

/**
 * A timestamp argument in epoch milliseconds, or null where absent. An
 * unreadable one throws rather than falling back to the default window.
 */
export function requestedInstant(raw: unknown, name: string): number | null {
  if (raw == null) return null;
  const millis = typeof raw === 'string' ? timestampMillis(raw) : null;
  if (millis === null) {
    throw new Error(
      `"${name}" must be an ISO 8601 timestamp such as "2026-08-29T09:00:00Z", or a date ` +
        'such as "2026-08-29". A time given without a timezone is read as UTC.',
    );
  }
  return millis;
}

/**
 * A caller's requested bound, floored to a whole number in `[1, max]`, or
 * `fallback` where not a finite number. The numbers are the family's own.
 */
export function effectiveLimit(raw: unknown, fallback: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(1, Math.floor(raw)));
}

/** All {@link watchJob} may call: it observes a job and starts nothing. */
type JobTracker = Pick<TrueNasApiClient<ApiSurface>['api'], 'trackJob'>;

/** What a bounded watch of one job established. `job_state` is as the system spelled it. */
export interface WatchedJob {
  job_id: number | null;
  ended: boolean;
  succeeded: boolean | null;
  job_state: string | null;
  error: string | null;
  finished_at: string | null;
  /**
   * The error that cut the watch after the job was seen. Null where the job
   * ended, the bound ran out or no job was seen, so null beside `ended: false`
   * still covers a job running past the bound.
   */
  watch_error: string | null;
}

/** Shared `resultGuidance` sentence for {@link WatchedJob.watch_error}. */
export const WATCH_ERROR_GUIDANCE =
  '`watch_error` is why following the job stopped before it ended — a dropped connection, a failed read of ' +
  'the job — and null where the job ended, where the watch ran out first, or where no job was seen. A NULL ' +
  '`watch_error` BESIDE `ended` FALSE STILL COVERS A JOB RUNNING PAST THE WATCH, and a set one is not the job ' +
  'failing: only following it stopped.';

/**
 * Follow a job for at most `watchMs` and report what was established. Every
 * job-backed tool uses this; invariants a change must keep:
 *
 * - `started` is the caller's cold `callAndGetJobId` observable, kept apart
 *   from `trackJob` (not `api.job`) so an error while following is separable
 *   from the call failing. An error after the job id is correlated ends the
 *   watch and is reported; one before it still throws.
 * - The bound unsubscribes; `trackJob` only observes, so the job keeps running.
 * - `ended` needs the tracking to COMPLETE (the client's terminal set, not a
 *   list here) and a record; a completion with no emission is no such job.
 * - `job_id` comes from the correlation, the one fact that survives a watch
 *   that established nothing else.
 * - `successStates` and `watchMs` are each tool's own, not shared constants.
 * - A job's `result` is not in the shape. A tool whose method declares one
 *   reads it by named field in `extra`, which is given the raw record; nothing
 *   raw may reach the result, since job records can carry secrets.
 */
export async function watchJob<Extra extends object = Record<never, never>>(
  api: JobTracker,
  started: Observable<number>,
  options: {
    watchMs: number;
    successStates: ReadonlySet<string>;
    extra?: (record: Record<string, unknown> | null, ended: boolean) => Extra;
  },
): Promise<WatchedJob & Extra> {
  // Unsubscribing at the bound is not a completion, so this stays false for a
  // job still running when the watch ends.
  let completed = false;
  let sawJob = false;
  let jobId: number | null = null;
  let watchError: string | null = null;
  const watched = await lastValueFrom(
    started.pipe(
      tap((correlated) => {
        sawJob = true;
        jobId = numberOrNull(correlated);
      }),
      switchMap((correlated) => api.trackJob(correlated)),
      tap({
        complete: () => {
          completed = true;
        },
      }),
      // Once the job is seen the operation is under way: report the error
      // rather than reject and lose the job id.
      catchError((error: unknown) => {
        if (!sawJob) return throwError(() => error);
        watchError = errorText(error);
        return EMPTY;
      }),
      takeUntil(timer(options.watchMs)),
    ),
    // Nothing arrived about the job: reported, not thrown, since it may be running.
    { defaultValue: null },
  );
  const record = recordOrNull(watched);
  const ended = completed && textOrNull(record?.['state']) !== null;
  return jobReport(record, { jobId, ended, watchError, ...options });
}

/**
 * The {@link WatchedJob} a job record shows, with `extra`'s fields: the one
 * reading of a record, for {@link watchJob} and for a task whose job has
 * ended. `ended` is the caller's to establish.
 */
export function jobReport<Extra extends object = Record<never, never>>(
  record: Record<string, unknown> | null,
  options: {
    jobId: number | null;
    ended: boolean;
    watchError: string | null;
    successStates: ReadonlySet<string>;
    extra?: (record: Record<string, unknown> | null, ended: boolean) => Extra;
  },
): WatchedJob & Extra {
  const state = textOrNull(record?.['state']);
  const ended = options.ended && state !== null;
  const reported: WatchedJob = {
    job_id: options.jobId,
    ended,
    succeeded: ended ? options.successStates.has(state) : null,
    job_state: state,
    error: textOrNull(record?.['error']),
    // Gated on `ended` so it cannot contradict it.
    finished_at: ended ? isoOrNull(jobMillis(record?.['time_finished'])) : null,
    watch_error: options.watchError,
  };
  return { ...reported, ...options.extra?.(record, ended) } as WatchedJob & Extra;
}

/** {@link jobReport} for a task's job, which has ended, read from its final record. */
export function endedJob<Extra extends object = Record<never, never>>(
  record: Record<string, unknown>,
  successStates: ReadonlySet<string>,
  extra?: (record: Record<string, unknown> | null, ended: boolean) => Extra,
): WatchedJob & Extra {
  return jobReport(record, {
    jobId: numberOrNull(record['id']),
    ended: true,
    watchError: null,
    successStates,
    ...(extra === undefined ? {} : { extra }),
  });
}

/** The params a job was started with, as its record lists them; `[]` where it lists none readable. */
export function jobArguments(record: Record<string, unknown>): unknown[] {
  const listed = record['arguments'];
  return Array.isArray(listed) ? (listed as unknown[]) : [];
}

/*
 * The switching tools' shared half: tools that move one row's boolean through
 * an `(id, { field })` update answering with the updated row. Each tool's own
 * naming and id source stay in its file and are passed in.
 */

/**
 * The listed row whose `id` is `id`, or null. Checked on the response, never
 * the first row: a filter the middleware dropped returns the whole table.
 */
export function rowWithId(rows: unknown, id: number): Record<string, unknown> | null {
  if (!Array.isArray(rows)) return null;
  for (const row of rows) {
    const held = recordOrNull(row);
    if (held !== null && numberOrNull(held['id']) === id) return held;
  }
  return null;
}

/** The plan's sentence about the switch; an unreadable current state claims neither direction. */
export function switchSentence(current: boolean | null, target: boolean): string {
  if (current === null) {
    return 'Whether it is enabled could not be read, so this may change nothing.';
  }
  if (current === target) {
    return `It is already ${current ? 'enabled' : 'disabled'}, so this changes nothing and is not an error.`;
  }
  return `It is ${current ? 'enabled' : 'disabled'}, so this will ${target ? 'enable' : 'disable'} it.`;
}

/**
 * The params the read actually sends: `api.query` always dispatches
 * `[filters, options ?? {}]`, so the plan shows the empty options too.
 */
function readParams(id: number): unknown {
  return [[['id', '=', id]], {}];
}

/** The plan's first step: the read `execute` makes before the mutation. */
export function readStep(method: string, noun: string, id: number): PlanStep {
  return {
    method,
    params: readParams(id),
    description:
      `Read this system's ${noun} with id ${id}, to report whether it was ` +
      'already in the state this call moves it to. Changes nothing.',
    summary: `Check whether the ${noun} is already set that way`,
    kind: 'check',
  };
}

/** A step's `caution`, spread in only where there is one, so no `caution` key otherwise. */
export function optionalCaution(caution: string | undefined): Pick<PlanStep, 'caution'> {
  return caution === undefined ? {} : { caution };
}

/**
 * A switching tool's outcome, from the read before the call and the update's
 * response. `changed` compares the two readings, never the request;
 * `confirmed` is whether the response matches the request; both are null where
 * a reading is. The read is caught, and the update is sent whatever it said:
 * branching on it would be acting on state the confirmation token cannot bind.
 * `field` names `previously_<field>` and `resulting_<field>`.
 */
export async function switchOutcome(
  read: () => Promise<unknown>,
  update: () => Promise<unknown>,
  id: number,
  wanted: boolean,
  field = 'enabled',
): Promise<Record<string, unknown>> {
  let row: Record<string, unknown> | null = null;
  let lookupError: string | null = null;
  try {
    row = rowWithId(await read(), id);
  } catch (reason) {
    lookupError = errorText(reason);
  }
  const updated = await update();
  const previous = row === null ? null : booleanOrNull(row[field]);
  // The update answers with the updated row, so this is what resulted.
  const resulting = booleanOrNull(recordOrNull(updated)?.[field]);
  return {
    lookup: lookupError !== null ? 'UNREADABLE' : row === null ? 'NOT_FOUND' : 'FOUND',
    lookup_error: lookupError,
    [`previously_${field}`]: previous,
    [`resulting_${field}`]: resulting,
    changed: previous === null || resulting === null ? null : previous !== resulting,
    confirmed: resulting === null ? null : resulting === wanted,
  };
}

/**
 * The host the client is connected over, without port (IPv6 bracketed), or
 * null. `hostname$` answers at once; a closed client completes it, which
 * `firstValueFrom` raises and the catch reads as unknown.
 */
export async function connectedHost(system: SystemHandle): Promise<string | null> {
  try {
    const host = await firstValueFrom(system.client.connection.hostname$);
    return host === null ? null : new URL(`https://${host}`).hostname;
  } catch {
    return null;
  }
}
