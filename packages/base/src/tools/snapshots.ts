import type { CallParams } from '@truenas/api-client';
import { firstValueFrom } from 'rxjs';
import { Role } from '@/interfaces';
import { ApiSurface, MutatingTool, ReadOnlyTool, ToolContext } from '@/catalog/tool';
import {
  MAX_TIME_MS,
  MiddlewareDate,
  effectiveLimit,
  errorText,
  isoOrNull,
  numberOrNull,
  recordOrNull,
  textOrNull,
} from '@/tools/common';

/**
 * Snapshots family: the snapshots that exist, taking a new one, cloning one
 * into a new dataset, and protecting one from destruction.
 */

interface SnapshotArgs {
  dataset: string;
  name: string;
  recursive: boolean;
}

function parseArgs(args: Record<string, unknown>): SnapshotArgs {
  const dataset = args['dataset'];
  const name = args['name'];
  if (typeof dataset !== 'string' || dataset.length === 0) {
    throw new Error('"dataset" is required');
  }
  if (typeof name !== 'string' || name.length === 0) {
    throw new Error('"name" is required');
  }
  // Strict: coercing "true" or 1 would run a call other than the one approved.
  const recursive = args['recursive'];
  if (recursive != null && typeof recursive !== 'boolean') {
    throw new Error('"recursive" must be a boolean');
  }
  return { dataset, name, recursive: recursive === true };
}

function createParams(args: SnapshotArgs): CallParams<ApiSurface, 'pool.snapshot.create'> {
  return [{ dataset: args.dataset, name: args.name, recursive: args.recursive }];
}

/**
 * Hoisted so the read and its plan step cannot drift apart (`extra` is an open
 * record, so nothing is lost to widening). The filter cannot be hoisted without
 * widening out of the filter tuple, so it is written twice and the spec checks
 * the plan step against the call `execute` makes.
 */
const DATASET_READ_OPTIONS = { extra: { retrieve_children: false, properties: ['used'] } };

/** `api.query` dispatches `[filters, options]`, so the step names both. */
function datasetReadParams(dataset: string): unknown {
  return [[['id', '=', dataset]], DATASET_READ_OPTIONS];
}

/**
 * Matched on the response, not counted: a filter that did not apply returns
 * every dataset, and a length check would answer "it exists" for any name.
 */
async function datasetExists(ctx: ToolContext, dataset: string): Promise<boolean> {
  const matches = await firstValueFrom(
    ctx.system.client.api.query('pool.dataset.query', [['id', '=', dataset]], DATASET_READ_OPTIONS),
  );
  return matches.some((row) => stringOrNull(row['id']) === dataset);
}

/**
 * For `snapshots_create` a plan-time check only: a dataset deleted between
 * approval and confirm surfaces as the middleware's error at execute time.
 */
async function assertDatasetExists(ctx: ToolContext, dataset: string): Promise<void> {
  if (!(await datasetExists(ctx, dataset))) {
    throw new Error(`Dataset "${dataset}" does not exist`);
  }
}

export const createSnapshot: MutatingTool = {
  name: 'snapshots_create',
  description:
    'Creates a ZFS snapshot of a dataset. Two-phase: called without a ' +
    'confirmation_token it returns a plan for user approval; called with one ' +
    'it creates the snapshot.',
  inputSchema: {
    type: 'object',
    properties: {
      dataset: {
        type: 'string',
        description: 'Dataset to snapshot, e.g. "tank/media".',
      },
      name: {
        type: 'string',
        description: 'Snapshot name, e.g. "before-cleanup".',
      },
      recursive: {
        type: 'boolean',
        description: 'Also snapshot child datasets. Default false.',
      },
    },
    required: ['dataset', 'name'],
  },
  requiredRole: Role.Full,
  mutating: true,
  destructiveness: 'reversible',
  normalizeArgs(rawArgs) {
    const args = parseArgs(rawArgs);
    return { dataset: args.dataset, name: args.name, recursive: args.recursive };
  },
  async plan(ctx, rawArgs) {
    const args = parseArgs(rawArgs);
    await assertDatasetExists(ctx, args.dataset);
    return [
      {
        method: 'pool.snapshot.create',
        params: createParams(args),
        description:
          `Create snapshot "${args.dataset}@${args.name}"` +
          (args.recursive ? ' recursively (including child datasets)' : ''),
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const args = parseArgs(rawArgs);
    const snapshot = await firstValueFrom(
      ctx.system.client.api.call('pool.snapshot.create', createParams(args)),
    );
    return { created: snapshot['name'] };
  },
};

/** Both numbers are stated in the description; the applied bound is returned. */
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

/**
 * Every snapshot in scope is read so the newest can be chosen here, up to this
 * many; also stated in the description. One read rather than pages: the
 * middleware lists every snapshot from ZFS on each query before applying
 * `offset` and `limit`, so each page would repeat the whole read, and pages
 * with no `order_by` could skip or repeat a row as snapshots come and go.
 * One under the middleware's `limit` maximum of 10000, so the read can ask
 * for one row over it.
 */
const READ_CEILING = 9_999;

const OVER_CEILING_NOTE =
  `This scope holds more than ${READ_CEILING} snapshots and only ${READ_CEILING} were ` +
  "read, of the system's own choosing, so these entries are the newest of those read " +
  'and not necessarily the newest it holds. Narrow the scope with `dataset`.';

/** Restated `unknown`: the declared types are a claim, and the guards decide. */
interface SnapshotProperty {
  rawvalue?: unknown;
  parsed?: unknown;
}

/**
 * Read from `rawvalue`, ZFS's own epoch seconds; `parsed` is the middleware's
 * rendering, whose format has differed between releases.
 */
function creationMillis(property: unknown): number | null {
  const raw = (property as SnapshotProperty | undefined)?.rawvalue;
  // Digits or nothing: `Number('')` is 0, which would read as the epoch.
  const seconds =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && /^-?\d+$/.test(raw)
        ? Number(raw)
        : null;
  if (seconds === null || !Number.isFinite(seconds)) return null;
  const millis = seconds * 1000;
  return Number.isFinite(millis) && Math.abs(millis) <= MAX_TIME_MS ? millis : null;
}

/** Null, never 0, where the size could not be read. */
function propertyBytes(property: unknown): number | null {
  const parsed = (property as SnapshotProperty | undefined)?.parsed;
  return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : null;
}

/** Unlike `textOrNull`, keeps an empty string. */
function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function snapshotProperty(properties: unknown, name: string): unknown {
  return typeof properties === 'object' && properties !== null
    ? (properties as Record<string, unknown>)[name]
    : undefined;
}

/**
 * The middleware answers `holds` as `{ truenas: 1 }` or `{}`: a hold under any
 * other tag never appears, so `false` is "no `truenas` tag", not "no ZFS hold".
 * A missing or non-record payload is null, never false: false invites pruning.
 */
function heldOf(value: unknown): boolean | null {
  const holds = recordOrNull(value);
  if (holds === null) return null;
  // `Object.hasOwn` and not `in`, which walks the prototype.
  if (!Object.hasOwn(holds, 'truenas')) return false;
  const count = numberOrNull(holds['truenas']);
  return count === null ? null : count > 0;
}

/** A string with no zone is not matched: reading it as UTC could be hours off. */
const ZONED_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * The client declares `datetime` a string, while middleware times usually
 * arrive as a `{ $date }` envelope of epoch milliseconds; neither was checked
 * on a live system, so both are read, and a bare number too.
 */
function removalMillis(value: unknown): number | null {
  const raw = typeof value === 'object' && value !== null ? (value as MiddlewareDate).$date : value;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && Math.abs(raw) <= MAX_TIME_MS ? raw : null;
  }
  if (typeof raw !== 'string' || !ZONED_INSTANT.test(raw)) return null;
  const millis = Date.parse(raw);
  return Number.isFinite(millis) && Math.abs(millis) <= MAX_TIME_MS ? millis : null;
}

interface ScheduledRemoval {
  at: string | null;
  source: string | null;
  periodic_snapshot_task_id: number | null;
}

/**
 * A record whose `datetime` could not be read is kept, not nulled: it still
 * says a removal is scheduled, where a null would suggest none is.
 */
function scheduledRemovalOf(value: unknown): ScheduledRemoval | null {
  const retention = recordOrNull(value);
  if (retention === null) return null;
  const millis = removalMillis(retention['datetime']);
  return {
    at: isoOrNull(millis),
    source: textOrNull(retention['source']),
    periodic_snapshot_task_id: numberOrNull(retention['periodic_snapshot_task_id']),
  };
}

/**
 * Strict: a coerced `"true"` read as false would report null on every entry,
 * indistinguishable from a system that does not report the field.
 */
function requestedField(raw: unknown, name: string): boolean {
  if (raw == null) return false;
  if (typeof raw !== 'boolean') throw new Error(`"${name}" must be a boolean`);
  return raw;
}

/** Strict: a bad `dataset` read as "all of them" would answer the wrong question. */
function requestedDataset(raw: unknown): string | null {
  if (raw == null) return null;
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new Error('"dataset" must be a non-empty string');
  }
  return raw;
}

/** Lenient: a misread `limit` changes only how many come back, and the applied one is returned. */
function snapshotLimit(raw: unknown): number {
  return effectiveLimit(raw, DEFAULT_LIMIT, MAX_LIMIT);
}

/** Newest first; a snapshot whose creation time could not be read goes last. */
function byNewestFirst(a: { created: number | null }, b: { created: number | null }): number {
  if (a.created === null) return b.created === null ? 0 : 1;
  if (b.created === null) return -1;
  return b.created - a.created;
}

export const snapshotsList: ReadOnlyTool = {
  name: 'snapshots_list',
  description:
    'Lists the ZFS snapshots that exist, optionally for one dataset, newest ' +
    'first. Each entry carries `name`, the full `dataset@snapshot` name; ' +
    '`dataset`, the dataset the snapshot was taken of, which matches `id` in ' +
    '`storage_list_datasets`; `created`, when it was taken, as an ISO 8601 ' +
    'UTC timestamp; and `referenced_bytes`, the data that snapshot ' +
    'references. Each of those four is null where the system reported no ' +
    'value this tool can read, and null is not zero: a snapshot referencing ' +
    'nothing reports `referenced_bytes: 0`. A snapshot with no readable `created` is ' +
    'ordered last rather than first. Pass `dataset` to list only that ' +
    "dataset's snapshots; a dataset that does not exist is an error naming " +
    'it, so an empty list always means that dataset has no snapshots rather ' +
    'than that it is not there. The result is bounded: `snapshots` holds the ' +
    'newest `limit` entries in scope, so the first is the latest snapshot — ' +
    '100 by default and 1000 at most, and the `limit` returned is the bound ' +
    'actually applied. `total` is how many snapshots the scope holds; only ' +
    'where it equals the entries returned is the list everything that ' +
    'exists. Up to 9999 snapshots are read and sorted. Where the scope holds ' +
    'more, `truncated` is true, `total` is null and `note` says so: the ' +
    'entries are the newest of the 9999 the system chose to return, not ' +
    'necessarily the newest it holds, and cannot show that a snapshot is ' +
    'absent. Narrow it with `dataset` until `truncated` is false. Two ' +
    'further fields say whether a snapshot is protected and ' +
    'whether anything is scheduled to remove it, and both are opt-in: `held` ' +
    'is reported only when `report_held` is true, `scheduled_removal` only ' +
    'when `report_scheduled_removal` is true, and each is null on every entry ' +
    'when its own argument was not passed. `held` REPORTS TRUENAS\'S OWN HOLD ' +
    'TAG AND NOT ANY ZFS HOLD: the system answers whether the `truenas` tag ' +
    'is on the snapshot and nothing else, so a hold placed under a different ' +
    'tag is invisible here and `held: false` means "no `truenas` tag" rather ' +
    'than "nothing is holding this". `scheduled_removal` is the system\'s own ' +
    'computation of when a snapshot is due to be removed rather than a ' +
    're-derivation from task schedules, and it carries `at`, that time as an ' +
    'ISO 8601 UTC timestamp; `source`, what schedules it, as the system ' +
    'spelled it; and `periodic_snapshot_task_id`, the owning task where the ' +
    'source is a periodic snapshot task and null where it is the snapshot\'s ' +
    'own removal-date property. ONLY ENABLED periodic snapshot tasks are ' +
    'considered — a snapshot owned solely by a disabled task reports null, ' +
    'and enabling that task changes the answer — and where several tasks own ' +
    'one snapshot the latest removal time is the one reported. IT DOES NOT ' +
    'ACCOUNT FOR HOLDS: the two fields are independent, and a held snapshot ' +
    'can report a removal time it will survive. `scheduled_removal: null` is ' +
    'the ordinary answer for a snapshot taken by hand, which parses against ' +
    "no task's naming schema and so is scheduled for removal by none, but it " +
    'is also what a snapshot whose retention the system reported unreadably ' +
    'answers with, and what every entry answers with when the argument was ' +
    'not passed — so a null does not on its own establish that nothing will ' +
    'remove the snapshot, and this tool does not separate those three. A ' +
    '`scheduled_removal` whose `at` is null is the other way round: a removal ' +
    'IS scheduled and its time could not be read. `held: null` reads the same ' +
    'way — the argument was not passed, or the hold state could not be read, ' +
    'and never "not held". Both arguments widen the read the system makes ' +
    'over every snapshot it holds, before `limit` bounds anything, so ask for ' +
    'them when they are wanted rather than by default.',
  inputSchema: {
    type: 'object',
    properties: {
      dataset: {
        type: 'string',
        minLength: 1,
        description: 'Only list snapshots of this dataset, e.g. "tank/media".',
      },
      limit: {
        type: 'number',
        minimum: 1,
        maximum: 1000,
        default: 100,
        description: 'Return at most this many snapshots. Default 100, maximum 1000.',
      },
      report_held: {
        type: 'boolean',
        default: false,
        description:
          "Also report whether TrueNAS's own hold tag is on each snapshot. " +
          'Default false, which reports `held: null` on every entry. Widens ' +
          'the read the system makes over every snapshot it holds, before ' +
          '`limit` bounds anything.',
      },
      report_scheduled_removal: {
        type: 'boolean',
        default: false,
        description:
          'Also report when an enabled periodic snapshot task is due to ' +
          'remove each snapshot. Default false, which reports ' +
          '`scheduled_removal: null` on every entry. Widens the read the ' +
          'system makes over every snapshot it holds, before `limit` bounds ' +
          'anything.',
      },
    },
  },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler(ctx, args) {
    const dataset = requestedDataset(args['dataset']);
    const limit = snapshotLimit(args['limit']);
    const reportHeld = requestedField(args['report_held'], 'report_held');
    const reportRemoval = requestedField(
      args['report_scheduled_removal'],
      'report_scheduled_removal',
    );
    const snapshots = await firstValueFrom(
      ctx.system.client.api.query(
        'pool.snapshot.query',
        dataset === null ? [] : [['dataset', '=', dataset]],
        {
          // No `order_by`: no field orders in time soundly. `createtxg` is a
          // string (999999 sorts after 1000000) and on a replication target
          // orders by receipt; the creation time is nested inside `properties`.
          // So everything in scope is read and sorted here before `limit`.
          //
          // One row over the ceiling, to detect a read that did not hold it all.
          limit: READ_CEILING + 1,
          // A row otherwise carries every ZFS property. `holds` and `retention`
          // widen the read over every snapshot before `limit` applies, so they
          // are opt-in. `extra` is an open record, so a misspelt key would be
          // dropped silently; the specs assert the fields come back populated.
          extra: {
            properties: ['creation', 'referenced'],
            ...(reportHeld ? { holds: true } : {}),
            ...(reportRemoval ? { retention: true } : {}),
          },
        },
      ),
    );
    // An empty list is the same for a missing dataset and one with no snapshots.
    if (snapshots.length === 0 && dataset !== null) {
      await assertDatasetExists(ctx, dataset);
    }
    const truncated = snapshots.length > READ_CEILING;
    const read = snapshots.slice(0, READ_CEILING);
    // Sorted before the bound, so the bound keeps the newest.
    const newest = read
      .map((snapshot) => ({
        snapshot,
        created: creationMillis(snapshotProperty(snapshot['properties'], 'creation')),
      }))
      .sort(byNewestFirst)
      .slice(0, limit);
    return {
      snapshots: newest.map(({ snapshot, created }) => {
        const properties = snapshot['properties'];
        return {
          name: stringOrNull(snapshot['name']),
          dataset: stringOrNull(snapshot['dataset']),
          created: isoOrNull(created),
          referenced_bytes: propertyBytes(snapshotProperty(properties, 'referenced')),
          // Null rather than absent, which would serialize to no key.
          held: reportHeld ? heldOf(snapshot['holds']) : null,
          scheduled_removal: reportRemoval ? scheduledRemovalOf(snapshot['retention']) : null,
        };
      }),
      // Null over the ceiling: how many the scope holds was not read.
      total: truncated ? null : read.length,
      truncated,
      note: truncated ? OVER_CEILING_NOTE : null,
      limit,
    };
  },
};

/**
 * `snapshot_clone`: the additive route back to a snapshot's data, since
 * rollback is rejected at registration.
 *
 * The clone call answers a bare `true`, so `execute` reads the destination
 * back afterwards and the plan names that read. The plan refuses a missing
 * snapshot or an existing destination (the middleware would refuse both) and
 * leaves the parent and free space to the middleware.
 *
 * `dataset_properties` is an open record and is never forwarded from a caller.
 */

interface CloneArgs {
  snapshot: string;
  destination: string;
}

function parseCloneArgs(args: Record<string, unknown>): CloneArgs {
  const snapshot = args['snapshot'];
  const destination = args['destination'];
  if (typeof snapshot !== 'string' || snapshot.length === 0) {
    throw new Error('"snapshot" is required');
  }
  if (typeof destination !== 'string' || destination.length === 0) {
    throw new Error('"destination" is required');
  }
  return { snapshot, destination };
}

function cloneParams(args: CloneArgs): CallParams<ApiSurface, 'pool.snapshot.clone'> {
  return [{ snapshot: args.snapshot, dataset_dst: args.destination }];
}

/**
 * `id` and `name` are separate declared fields with no stated relationship, so
 * the filter and the match both cover each (an `id`-only filter would return
 * nothing to compare where they differ). Whether `pool.snapshot.clone` accepts
 * either spelling is unconfirmed; the caller's string is what `execute` sends.
 * Matched on the response, since a dropped filter returns every snapshot. One
 * property is asked for because an empty list is not documented to mean none.
 */
async function snapshotExists(ctx: ToolContext, snapshot: string): Promise<boolean> {
  const matches = await firstValueFrom(
    ctx.system.client.api.query(
      'pool.snapshot.query',
      [['OR', [[['id', '=', snapshot]], [['name', '=', snapshot]]]]],
      { extra: { properties: ['creation'] } },
    ),
  );
  return matches.some(
    (row) => stringOrNull(row['id']) === snapshot || stringOrNull(row['name']) === snapshot,
  );
}

export const snapshotClone: MutatingTool = {
  name: 'snapshot_clone',
  description:
    'Creates a new ZFS dataset from an existing snapshot, so the data in that ' +
    'snapshot can be read and copied out without altering the dataset it was ' +
    'taken of. Two-phase: called without a confirmation_token it returns a ' +
    'plan for user approval; called with one it creates the clone. THIS ' +
    'DELETES NOTHING AND CHANGES NOTHING THAT EXISTS. The source snapshot and ' +
    'the dataset it was taken of are untouched, and everything written since ' +
    'the snapshot was taken is still there — which is what makes this the ' +
    'route back to a snapshot\'s contents, since rolling a dataset back would ' +
    'discard that work and no tool here does it. THE CLONE PINS THE SNAPSHOT ' +
    'IT CAME FROM: a clone shares its blocks with that snapshot, so the ' +
    'snapshot cannot be destroyed while the clone exists and the space it ' +
    'references stays in use. That reaches retention — a snapshot ' +
    '`snapshots_list` reports a `scheduled_removal` for may still be there ' +
    'after that time once it has been cloned. Standard ZFS refuses to destroy ' +
    'a snapshot with dependent clones; HOW TRUENAS REPORTS A REMOVAL THAT ' +
    'THEN FAILS IS (unconfirmed) here, so what is claimed is the pinning and ' +
    'not the error. `snapshot` is the full `dataset@snapshot` name as ' +
    '`snapshots_list` reports it in `name`; `destination` is the full name of ' +
    'the dataset to create, in the form `storage_list_datasets` reports as ' +
    '`id`. PLANNING FAILS AND NAMES WHAT WAS WRONG in two cases: where this ' +
    'system lists no snapshot under the name given, and where a dataset ' +
    'already exists at the destination. THOSE ARE THE TWO IT CHECKS FOR, not ' +
    'the only two ways planning fails — a malformed argument, or a read that ' +
    'did not complete, fails it too and names neither. Nothing else about the ' +
    "call is checked: whether the destination's parent dataset exists, and " +
    'whether the pool has room, are the middleware\'s to refuse, and this ' +
    'tool does not offer a second opinion about either. ' +
    '`dataset_properties` IS NOT ACCEPTED and none is ' +
    'sent: the clone takes the source snapshot\'s own properties. NOTHING ' +
    'HERE TOUCHES THE CLONE AFTERWARDS — this tool does not promote it, ' +
    'delete it or set anything on it, and no other tool in this catalog does ' +
    'either. From that point it is an ordinary dataset, and ' +
    '`storage_list_datasets` is where it is visible. So `destructiveness: ' +
    "'reversible'` records that this operation removes nothing; it does not " +
    'mean the clone can be undone from here, which would mean deleting the ' +
    'dataset it made. The result reports the two arguments as they were sent, ' +
    'under `snapshot` and `destination`, and what the read immediately after ' +
    'the clone call found: `destination_found` is true where a dataset with ' +
    'that name was listed, false where that read completed and listed none, ' +
    'and NULL WHERE THE READ ITSELF FAILED, with `destination_read_error` ' +
    'naming why and null in the other two cases. A null is not a failed ' +
    'clone — the call had already been accepted by then, and this tool simply ' +
    'could not establish the outcome; `storage_list_datasets` settles it. ' +
    '`destination_found: false` is the one to act on: the call did not reject ' +
    'and the dataset was not there to read back.',
  inputSchema: {
    type: 'object',
    properties: {
      snapshot: {
        type: 'string',
        minLength: 1,
        description:
          'The snapshot to clone, as its full `dataset@snapshot` name — the ' +
          '`name` `snapshots_list` reports, e.g. "tank/media@nightly-1", on ' +
          'the system being targeted.',
      },
      destination: {
        type: 'string',
        minLength: 1,
        description:
          'Full name of the dataset to create, e.g. "tank/media-restore". ' +
          'Must not already exist; planning fails naming it if it does. Its ' +
          'parent must exist, which this tool does not check.',
      },
    },
    required: ['snapshot', 'destination'],
  },
  requiredRole: Role.Full,
  mutating: true,
  destructiveness: 'reversible',
  normalizeArgs(rawArgs) {
    const args = parseCloneArgs(rawArgs);
    // Named one by one, which also drops a caller's `dataset_properties`.
    return { snapshot: args.snapshot, destination: args.destination };
  },
  async plan(ctx, rawArgs) {
    const args = parseCloneArgs(rawArgs);
    if (!(await snapshotExists(ctx, args.snapshot))) {
      throw new Error(`No snapshot named "${args.snapshot}" on this system`);
    }
    if (await datasetExists(ctx, args.destination)) {
      throw new Error(`A dataset already exists at "${args.destination}"`);
    }
    return [
      {
        method: 'pool.snapshot.clone',
        params: cloneParams(args),
        description:
          `Clone snapshot "${args.snapshot}" into a new dataset ` +
          `"${args.destination}". The snapshot and the dataset it was taken ` +
          'of are not modified and nothing is deleted. The new dataset shares ' +
          'its blocks with the snapshot, which then cannot be destroyed while ' +
          'the clone exists.',
      },
      {
        method: 'pool.dataset.query',
        params: datasetReadParams(args.destination),
        description:
          `Read "${args.destination}" back, to report whether the clone is ` +
          'there. Changes nothing.',
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const args = parseCloneArgs(rawArgs);
    await firstValueFrom(ctx.system.client.api.call('pool.snapshot.clone', cloneParams(args)));
    // Caught: the clone has landed, and this read only describes the outcome.
    let found: boolean | null = null;
    let readError: string | null = null;
    try {
      found = await datasetExists(ctx, args.destination);
    } catch (reason) {
      readError = errorText(reason);
    }
    return {
      snapshot: args.snapshot,
      destination: args.destination,
      destination_found: found,
      destination_read_error: readError,
    };
  },
};

/**
 * `snapshot_set_hold`: hold and release take the same params, so one tool with
 * a discriminator.
 *
 * The directions are not symmetric: `hold` adds the `truenas` tag only, while
 * `release` passes no tag, which the middleware documents as removing ALL hold
 * tags, including ones `snapshots_list` never reports. So a release cannot be
 * undone from here.
 *
 * Both methods answer `null`, so `execute` reads the hold state, calls, and
 * reads again; `changed` compares the readings, not the request. The read is
 * one plan step whose description says it runs again afterwards.
 */

interface HoldArgs {
  snapshot: string;
  held: boolean;
  recursive: boolean;
}

/** Strict: a coerced `"false"` would release a snapshot the caller asked to hold. */
function parseHoldArgs(args: Record<string, unknown>): HoldArgs {
  const snapshot = args['snapshot'];
  if (typeof snapshot !== 'string' || snapshot.length === 0) {
    throw new Error('"snapshot" is required');
  }
  const held = args['held'];
  if (typeof held !== 'boolean') {
    throw new Error('"held" is required and must be a boolean');
  }
  const recursive = args['recursive'];
  if (recursive != null && typeof recursive !== 'boolean') {
    throw new Error('"recursive" must be a boolean');
  }
  return { snapshot, held, recursive: recursive === true };
}

/**
 * Hoisted, with the filter written twice, as {@link DATASET_READ_OPTIONS} is.
 * One property is asked for because an empty list is not documented to mean none.
 */
const HOLD_READ_OPTIONS = { extra: { properties: ['creation'], holds: true } };

function holdReadParams(snapshot: string): unknown {
  return [[['OR', [[['id', '=', snapshot]], [['name', '=', snapshot]]]]], HOLD_READ_OPTIONS];
}

interface HoldReading {
  listed: boolean;
  /** Null where the snapshot was not listed or reported no readable hold state. */
  held: boolean | null;
}

/** Matched on both name fields, as {@link snapshotExists} is; never the first row. */
async function readHoldState(ctx: ToolContext, snapshot: string): Promise<HoldReading> {
  const matches = await firstValueFrom(
    ctx.system.client.api.query(
      'pool.snapshot.query',
      [['OR', [[['id', '=', snapshot]], [['name', '=', snapshot]]]]],
      HOLD_READ_OPTIONS,
    ),
  );
  const row = matches.find(
    (candidate) =>
      stringOrNull(candidate['id']) === snapshot || stringOrNull(candidate['name']) === snapshot,
  );
  return row === undefined
    ? { listed: false, held: null }
    : { listed: true, held: heldOf(row['holds']) };
}

function lookupOf(reading: HoldReading | null, error: string | null): string {
  if (error !== null) return 'UNREADABLE';
  return reading !== null && reading.listed ? 'FOUND' : 'NOT_FOUND';
}

/**
 * An already-released snapshot is not a no-op: a release still removes tags
 * this tool cannot see. On a recursive call only the named snapshot was read,
 * so each sentence names it and says the children were not read.
 */
function holdEffectSentence(current: boolean | null, target: boolean, recursive: boolean): string {
  // Not "it" on a recursive call, which would read as the whole operation.
  const subject = recursive ? 'The snapshot named' : 'It';
  const scope = recursive ? ' for the snapshot named' : '';
  const unread = recursive
    ? " Its children's hold state was not read, so nothing here says what this does to them."
    : '';
  if (current === null) {
    return (
      `Whether TrueNAS's hold tag is on ${recursive ? 'the snapshot named' : 'it'} could not ` +
      `be read, so this may change nothing${scope}.${unread}`
    );
  }
  if (target) {
    return current
      ? `${subject} already carries that tag, so this changes nothing${scope} and is not an error.${unread}`
      : `${subject} carries no \`truenas\` tag, so this will place one.${unread}`;
  }
  return current
    ? `${subject} carries that tag, so this will remove it, along with any other hold tag on it.${unread}`
    : `${subject} carries no \`truenas\` tag, so this is not an error — but a hold placed ` +
        `under any other tag would still be removed, and this catalog cannot see one.${unread}`;
}

function recursiveSentence(recursive: boolean): string {
  return recursive
    ? ' RECURSIVELY: this is applied to the snapshot\'s children as well as to it, ' +
        'so it reaches more than the one snapshot named.'
    : '';
}

export const snapshotSetHold: MutatingTool = {
  name: 'snapshot_set_hold',
  description:
    "Places or removes TrueNAS's hold on one ZFS snapshot, so the snapshot can " +
    'be protected from destruction or released again. Two-phase: called ' +
    'without a confirmation_token it returns a plan for user approval; called ' +
    'with one it sets the hold. A hold is the cheapest protection available ' +
    'here for the snapshot an operator would recover from — this catalog has ' +
    'no tool that deletes a named snapshot or rolls a dataset back, but ' +
    'retention, a periodic snapshot task or a person can still destroy one, ' +
    'and `snapshot_task_run` triggers a retention pass that does exactly that. ' +
    '`snapshot` is the full `dataset@snapshot` name as `snapshots_list` ' +
    'reports it in `name`, on the system being targeted. `held` says which of ' +
    'the two to do and is required: true places the hold, false removes it. ' +
    '`held: false` REMOVES EVERY HOLD TAG ON THE SNAPSHOT, NOT ONLY ' +
    "TRUENAS'S. The two directions are not symmetric — placing a hold adds the " +
    '`truenas` tag and only that tag, while removing one asks the system to ' +
    'remove all hold tags, including any placed outside TrueNAS, by another ' +
    'tool or by hand, which `snapshots_list` never reported and this tool ' +
    "cannot see. `recursive` applies the same operation to the snapshot's " +
    'children as well as to it, and a recursive release is the widest form of ' +
    'that: it can remove holds this catalog never reported, on snapshots it ' +
    'never named. Default false. PLANNING FAILS, NAMING THE SNAPSHOT, where ' +
    'this system lists no snapshot under the name given. WHETHER A HOLD ' +
    'ACTUALLY STOPS RETENTION DESTROYING THE SNAPSHOT IS (unconfirmed) HERE: a ' +
    'ZFS hold makes the destroy itself fail, and `snapshots_list`\'s ' +
    '`scheduled_removal` does not account for holds, so a held snapshot can ' +
    'report a removal time and the removal can still be attempted — but how ' +
    'TrueNAS reports or recovers from a destroy that fails was not read off a ' +
    'live system and is not claimed here. SETTING A HOLD ON AN ALREADY-HELD ' +
    'SNAPSHOT IS NOT AN ERROR, and neither is releasing one that is not held; ' +
    'the plan says which of the two it is about to do. The result reports ' +
    '`requested_held`, what was asked for; `previously_held`, the state read ' +
    'immediately before the call; `resulting_held`, the state read immediately ' +
    'after it; and `changed`, those two readings compared rather than the ' +
    'request. ALL THREE ARE READ FROM THE SNAPSHOT NAMED AND ESTABLISH NOTHING ' +
    'ABOUT ITS CHILDREN, so on a recursive call `changed` is not a statement ' +
    'about what the call reached: a recursive hold of an already-held snapshot ' +
    'reports `changed: false` having placed holds on children, and a recursive ' +
    'release reports what it removed from the snapshot named and nothing about ' +
    "the rest. EACH READING IS TRUENAS'S OWN HOLD TAG AND NOT ANY ZFS HOLD, the " +
    'same reading `snapshots_list` reports as `held`: the system answers ' +
    'whether the `truenas` tag is on the snapshot and nothing else, so ' +
    '`previously_held: false` means "no `truenas` tag" rather than "nothing ' +
    'was holding this". A `changed: false` ON A RELEASE THEREFORE DOES NOT ' +
    'MEAN NOTHING WAS REMOVED — a hold under another tag is invisible to both ' +
    'readings and would still have been removed. `previous_lookup` and ' +
    '`resulting_lookup` say what each read did: `FOUND` is a read that named ' +
    'this snapshot, `NOT_FOUND` a read that completed and listed none under ' +
    'this name, and `UNREADABLE` a read that failed, with ' +
    '`previous_read_error` and `resulting_read_error` naming why and null in ' +
    'the other two cases. EACH HAS THREE VALUES AND ITS READING HAS FOUR ' +
    'CAUSES FOR A NULL: the two failures above, and ALSO `FOUND` where the ' +
    'snapshot was listed and reported no hold state this tool could read. So a ' +
    'lookup alone does not tell them apart, and `FOUND` beside a null reading ' +
    'is that fourth case. `changed` IS NULL WHERE EITHER READING IS, WHICH IS ' +
    'NOT "NOTHING CHANGED". THE CALL IS MADE IN ALL OF THOSE CASES, because ' +
    'what runs must be what was approved — and a read that failed after it is ' +
    'not a failed call: the mutation had already landed and this tool simply ' +
    'could not establish the outcome. `snapshots_list` with `report_held` ' +
    "settles it. `destructiveness: 'reversible'` records that this operation " +
    'destroys no data; it changes what may destroy a snapshot later and ' +
    'destroys nothing itself. IT DOES NOT MEAN A RELEASE CAN BE UNDONE FROM ' +
    'HERE: setting the hold again places the `truenas` tag and only that tag, ' +
    'so any other tag a release removed is restored by nothing in this catalog.',
  inputSchema: {
    type: 'object',
    properties: {
      snapshot: {
        type: 'string',
        minLength: 1,
        description:
          'The snapshot to hold or release, as its full `dataset@snapshot` ' +
          'name — the `name` `snapshots_list` reports, e.g. ' +
          '"tank/media@nightly-1", on the system being targeted.',
      },
      held: {
        type: 'boolean',
        description:
          "True places TrueNAS's hold on the snapshot; false removes the " +
          'holds on it. FALSE REMOVES EVERY HOLD TAG, including any placed ' +
          'outside TrueNAS that this catalog never reported.',
      },
      recursive: {
        type: 'boolean',
        default: false,
        description:
          "Apply the same operation to the snapshot's children as well as to " +
          'it. Default false.',
      },
    },
    required: ['snapshot', 'held'],
  },
  requiredRole: Role.Full,
  mutating: true,
  destructiveness: 'reversible',
  normalizeArgs(rawArgs) {
    const args = parseHoldArgs(rawArgs);
    return { snapshot: args.snapshot, held: args.held, recursive: args.recursive };
  },
  async plan(ctx, rawArgs) {
    const args = parseHoldArgs(rawArgs);
    const reading = await readHoldState(ctx, args.snapshot);
    if (!reading.listed) {
      throw new Error(`No snapshot named "${args.snapshot}" on this system`);
    }
    return [
      {
        method: 'pool.snapshot.query',
        params: holdReadParams(args.snapshot),
        description:
          `Read the hold state of "${args.snapshot}", to report whether it was ` +
          'already in the state this call moves it to. Changes nothing. This ' +
          'same read is made again immediately after the call, to report the ' +
          'state that resulted.',
      },
      {
        method: args.held ? 'pool.snapshot.hold' : 'pool.snapshot.release',
        params: [args.snapshot, { recursive: args.recursive }],
        description:
          (args.held
            ? `Place TrueNAS's hold on snapshot "${args.snapshot}".`
            : `Remove the holds on snapshot "${args.snapshot}". THIS REMOVES EVERY ` +
              'HOLD TAG ON IT, including any placed outside TrueNAS that this ' +
              'catalog never reported.') +
          recursiveSentence(args.recursive) +
          ' ' +
          holdEffectSentence(reading.held, args.held, args.recursive),
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const args = parseHoldArgs(rawArgs);
    // Caught: this read only describes the outcome and must not cost the approval.
    let previous: HoldReading | null = null;
    let previousError: string | null = null;
    try {
      previous = await readHoldState(ctx, args.snapshot);
    } catch (reason) {
      previousError = errorText(reason);
    }
    // Unconditional: the confirmation token cannot bind a branch on fresh state.
    await firstValueFrom(
      args.held
        ? ctx.system.client.api.call('pool.snapshot.hold', [
            args.snapshot,
            { recursive: args.recursive },
          ])
        : ctx.system.client.api.call('pool.snapshot.release', [
            args.snapshot,
            { recursive: args.recursive },
          ]),
    );
    // The mutation has landed, so this read may not fail the tool either.
    let resulting: HoldReading | null = null;
    let resultingError: string | null = null;
    try {
      resulting = await readHoldState(ctx, args.snapshot);
    } catch (reason) {
      resultingError = errorText(reason);
    }
    const previouslyHeld = previous?.held ?? null;
    const resultingHeld = resulting?.held ?? null;
    return {
      snapshot: args.snapshot,
      requested_held: args.held,
      recursive: args.recursive,
      previous_lookup: lookupOf(previous, previousError),
      previous_read_error: previousError,
      previously_held: previouslyHeld,
      resulting_lookup: lookupOf(resulting, resultingError),
      resulting_read_error: resultingError,
      resulting_held: resultingHeld,
      changed:
        previouslyHeld === null || resultingHeld === null ? null : previouslyHeld !== resultingHeld,
    };
  },
};
