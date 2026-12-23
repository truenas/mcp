import type { CallParams, JobParams } from '@truenas/api-client';
import { firstValueFrom } from 'rxjs';
import { Role } from '@/interfaces';
import { ApiSurface, MutatingTool, PlanStep, ReadOnlyTool, SystemHandle, ToolContext } from '@/catalog/tool';
import {
  agreement,
  booleanOrNull,
  bytesText,
  checkNewDatasetName,
  errorText,
  listText,
  numberOrNull,
  optionalCaution,
  plural,
  recordOrNull,
  refuseArgs,
  strictTextList,
  RESERVED_DATASET_NAMES,
  textList,
  textOrNull,
  WATCH_ERROR_GUIDANCE,
  WatchedJob,
  watchJob,
} from '@/tools/common';

/** The client types a ZFS property's `parsed` as `unknown`, and `referenced` is
 * not a declared dataset field at all, so the value is restated to be reached. */
interface ZfsProperty {
  parsed?: unknown;
}

/**
 * Whether a pool's ZFS feature flags are current: the row's optional
 * `is_upgraded` first, and `pool.is_upgraded` only where the row carried no
 * boolean (`false` is an answer, not an absence).
 *
 * Null is "not established", never either verdict. The rejection is caught
 * rather than thrown because `system_health_report` and `fleet_health_rollup`
 * compose this tool, and one unreadable flag must not take down the report.
 */
async function featureFlagsCurrent(
  system: SystemHandle,
  id: unknown,
  stated: unknown,
): Promise<boolean | null> {
  const carried = booleanOrNull(stated);
  if (carried !== null) return carried;
  const poolId = numberOrNull(id);
  if (poolId === null) return null;
  try {
    const answer = await firstValueFrom(system.client.api.call('pool.is_upgraded', [poolId]));
    return booleanOrNull(answer);
  } catch {
    return null;
  }
}

export const poolStatus: ReadOnlyTool = {
  name: 'storage_pool_status',
  description:
    'Health and capacity of ZFS storage pools: status, whether the pool is ' +
    'healthy, and size/allocated/free in bytes. ' +
    "`feature_flags_current` is whether the pool's ZFS FEATURE FLAGS match " +
    'what the running TrueNAS version offers. True is a pool holding every ' +
    'feature this release has. False is a pool still on an older set, which ' +
    'keeps working — nothing fails, which is why an un-upgraded pool goes ' +
    'unnoticed — and simply never gets whatever the newer features were for. ' +
    "UPGRADING A POOL'S FEATURE FLAGS IS ONE-WAY AND CANNOT BE UNDONE. An " +
    'upgraded pool can no longer be read by an older ZFS, so upgrading it can ' +
    'PREVENT ROLLING THE SYSTEM BACK to an earlier TrueNAS version — which is ' +
    'why a false here is a fact to report and never a defect to fix ' +
    'implicitly. NOTHING IN THIS CATALOG UPGRADES A POOL: `pool.upgrade` is ' +
    'not a tool here, and the decision belongs to a person in the UI. ' +
    'A NULL `feature_flags_current` IS NOT A FALSE. Null is "this was not ' +
    'established", and SEVERAL causes reach it that this result separates ' +
    'NONE of: the system reported no flag on the pool row and no pool id to ' +
    'ask about separately, a separate read that was refused, a separate read ' +
    'that answered with something this tool could not take as a boolean, and ' +
    'any other way that read ended without producing one. What a null DOES ' +
    'rule out is that this tool read a boolean: it is not evidence that the ' +
    'pool is behind, and not evidence that it is current. ' +
    '`system_health_report` DOES NOT RAISE A FINDING FOR THIS, and its verdict ' +
    'says nothing about it either way: feature-flag currency is a ' +
    'configuration fact rather than a health problem. The system also reports ' +
    'it as a NOTICE-level `PoolUpgraded` alert, which `alerts_list` carries as ' +
    'prose — dismissed or not, since that tool includes dismissed alerts — for ' +
    'as long as the system raises it; this field is the same fact as a state ' +
    'per pool. A pool that is behind is therefore not a reason that report is ' +
    'anything other than OK, and this field is where the answer lives.',
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    const pools = await firstValueFrom(system.client.api.query('pool.query'));
    // The fallback reads go out together: one further round trip, not one per pool.
    const current = await Promise.all(
      pools.map((pool) => featureFlagsCurrent(system, pool.id, pool.is_upgraded)),
    );
    return pools.map((pool, position) => ({
      name: pool.name,
      status: pool.status,
      healthy: pool.healthy,
      size_bytes: pool.size,
      allocated_bytes: pool.allocated,
      free_bytes: pool.free,
      feature_flags_current: current[position],
    }));
  },
};

/**
 * Caller's name → the ZFS name asked for and the row field it answers under.
 * The middleware renames `dedup` and `encryption` on the way out (its
 * `dataset_query_utils.py`). Holds every property `dataset_set_property` and
 * `dataset_set_quota` change, so a value can be read before it is changed.
 */
const READABLE_PROPERTIES = {
  compression: { zfs: 'compression', field: 'compression' },
  atime: { zfs: 'atime', field: 'atime' },
  recordsize: { zfs: 'recordsize', field: 'recordsize' },
  snapdir: { zfs: 'snapdir', field: 'snapdir' },
  exec: { zfs: 'exec', field: 'exec' },
  readonly: { zfs: 'readonly', field: 'readonly' },
  quota: { zfs: 'quota', field: 'quota' },
  refquota: { zfs: 'refquota', field: 'refquota' },
  sync: { zfs: 'sync', field: 'sync' },
  deduplication: { zfs: 'dedup', field: 'deduplication' },
  encryption: { zfs: 'encryption', field: 'encryption_algorithm' },
} as const;

type ReadableProperty = keyof typeof READABLE_PROPERTIES;

const READABLE_NAMES = Object.keys(READABLE_PROPERTIES) as ReadableProperty[];

/** The properties asked for, each once and in the order given; null where none were. */
function parseReadableProperties(value: unknown): ReadableProperty[] | null {
  if (value === undefined) return null;
  if (!Array.isArray(value)) {
    throw new Error(`"properties" must be a list of property names from ${READABLE_NAMES.join(', ')}`);
  }
  const named: ReadableProperty[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !Object.hasOwn(READABLE_PROPERTIES, entry)) {
      throw new Error(`"${String(entry)}" is not a property this tool reads; it reads ${READABLE_NAMES.join(', ')}`);
    }
    if (!named.includes(entry as ReadableProperty)) named.push(entry as ReadableProperty);
  }
  return named;
}

/** One property of one dataset. Null is a part that could not be read, never a default. */
function propertyState(row: Record<string, unknown>, property: ReadableProperty): Record<string, string | null> {
  const held = recordOrNull(row[READABLE_PROPERTIES[property].field]);
  const source = held === null ? null : textOrNull(held['source']);
  return {
    value: held === null ? null : textOrNull(held['value']),
    source,
    // The middleware passes libzfs's source value through as `source_info`,
    // which for an inherited value is the ancestor's name; the client types it
    // `unknown`, so it is read only beside an INHERITED source (unconfirmed).
    inherited_from: held !== null && source?.toUpperCase() === 'INHERITED' ? textOrNull(held['source_info']) : null,
  };
}

const LIST_DATASETS_GUIDANCE =
  'Each row is `id`, `pool`, `type`, `mountpoint`, and `used` and `available` in bytes. Where `properties` ' +
  'was passed, each row also carries `properties`, an object keyed by the names asked for; without it the ' +
  'row has no such key. Each entry is `value`, `source` and `inherited_from`. `value` is as the system ' +
  "spelled it — ZFS's own lower-case values, and for `quota` and `refquota` a size as ZFS writes it, with " +
  '`datasets_quota_report` reporting them in bytes. `source` is where ZFS says the value comes from: ' +
  '`LOCAL` set on this dataset, `INHERITED` from an ancestor, `DEFAULT` from ZFS itself, as the system ' +
  "spelled it; those names are ZFS's, not declared by this API surface (unconfirmed). `inherited_from` is " +
  'the ancestor named where `source` is `INHERITED`, and null otherwise (unconfirmed). A NULL `value` OR ' +
  '`source` IS A PROPERTY THAT COULD NOT BE READ, NEVER A DEFAULT OR "UNSET": do not read it as off, and ' +
  'do not propose a change on the strength of it. A value whose source is INHERITED or DEFAULT is put ' +
  'back by INHERIT, not by setting the same value, which would set it on this dataset.';

export const listDatasets: ReadOnlyTool = {
  name: 'storage_list_datasets',
  description:
    'Lists ZFS datasets with type, mountpoint, and space usage. Optionally ' +
    'restricted to one pool. Optionally reports ZFS properties of every dataset ' +
    'listed, each with its value and its source: pass `properties` with the names ' +
    'wanted. Read a property here before proposing a change to it with ' +
    '`dataset_set_property` or `dataset_set_quota`.',
  resultGuidance: LIST_DATASETS_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      pool: {
        type: 'string',
        description: 'Only list datasets in this pool.',
      },
      properties: {
        type: 'array',
        items: { type: 'string', enum: [...READABLE_NAMES] },
        description:
          'ZFS properties to report for every dataset listed, by name. Omit it to list without properties. ' +
          '`encryption` is the encryption algorithm, `off` where the dataset is not encrypted.',
      },
    },
  },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }, args) {
    const asked = parseReadableProperties(args['properties']);
    // `retrieve_children` makes the middleware walk the tree; every dataset is
    // then a top-level entry that also nests its descendants under `children`,
    // so the list must not be flattened again.
    const datasets = await firstValueFrom(
      // Inlined: a filter written to a `const` widens to string[][] and no
      // longer satisfies the filter tuple.
      system.client.api.query(
        'pool.dataset.query',
        typeof args['pool'] === 'string' ? [['pool', '=', args['pool']]] : [],
        {
          extra: {
            retrieve_children: true,
            properties: ['used', 'available', ...(asked ?? []).map((name) => READABLE_PROPERTIES[name].zfs)],
          },
        },
      ),
    );
    return datasets.map((dataset) => ({
      id: dataset['id'],
      pool: dataset['pool'],
      type: dataset['type'],
      mountpoint: dataset['mountpoint'],
      // Passed through as the middleware sent it, not checked as a number.
      used: (dataset['used'] as ZfsProperty | undefined)?.parsed,
      available: (dataset['available'] as ZfsProperty | undefined)?.parsed,
      ...(asked === null
        ? {}
        : { properties: Object.fromEntries(asked.map((name) => [name, propertyState(dataset, name)])) }),
    }));
  },
};

/**
 * A byte-count property's value, or null. Null rather than a coerced zero: an
 * unreadable usage must not report as a dataset using nothing.
 */
function propertyBytes(property: unknown): number | null {
  const parsed = (property as ZfsProperty | undefined)?.parsed;
  return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : null;
}

/**
 * A quota in bytes: `0` where no limit is set (ZFS's own spelling), null where
 * it could not be read. Keeping those apart is the point: an unreadable quota
 * may already be exceeded.
 *
 * A null property or `parsed` is read as "no limit", because the create and
 * update payloads type the field `number | (0 | null)`. The query response
 * types `parsed` `unknown`, so this is a reading rather than a guarantee.
 */
function quotaLimit(property: unknown): number | null {
  if (property === null) return 0;
  // `in` throws on a primitive, so a non-object is unreadable rather than fatal.
  if (typeof property !== 'object') return null;
  if (!('parsed' in property)) return null;
  return (property as ZfsProperty).parsed === null ? 0 : propertyBytes(property);
}

/**
 * Usage as a percentage of a limit, or null where there is no readable limit.
 * Not capped at 100: a dataset past a lowered limit is the one worth finding.
 */
function usedPercent(used: number | null, limit: number | null): number | null {
  if (used === null || limit === null || limit <= 0) return null;
  return Math.round((used / limit) * 1000) / 10;
}

/**
 * How close each dataset is to its limits. Each limit is paired with the usage
 * it caps: `quota` caps `used` (with descendants and snapshots), `refquota`
 * caps `referenced` (the dataset alone). Any other pairing is wrong.
 */
export const quotaReport: ReadOnlyTool = {
  name: 'datasets_quota_report',
  description:
    'Quota limits on each ZFS dataset and how close it is to them. ZFS ' +
    'enforces two separate limits, and each is reported beside the usage it ' +
    'caps: `quota` caps `used_bytes`, the dataset together with its ' +
    'descendants and snapshots, while `refquota` caps `referenced_bytes`, the ' +
    'data the dataset itself holds alone. A parent with large children can ' +
    'therefore sit at its quota while its refquota is barely touched. ' +
    '`quota_bytes` and `refquota_bytes` are the limits in bytes. `0` means no ' +
    'limit of that kind is set, which is what ZFS itself reports and is not ' +
    'the same as null: null means the limit could not be read, so an ' +
    'unconstrained dataset stays distinct from one that may already be over a ' +
    'limit that cannot be seen. `quota_used_percent` and ' +
    '`refquota_used_percent` are the usage as a percentage of the matching ' +
    'limit, to one decimal place, and each is null whenever no percentage can ' +
    'be stated — no limit set, a limit that could not be read, or a usage ' +
    'that could not be read. Neither is capped at 100: a limit lowered below ' +
    'what a dataset already holds reads above it, and that is the dataset ' +
    'worth finding. `threshold_percent` restricts the result to datasets at ' +
    'or above that percentage of either limit; a dataset with no percentage ' +
    'at all is not returned when it is given. `id` and `pool` match the ' +
    'fields of the same names in `storage_list_datasets`.',
  inputSchema: {
    type: 'object',
    properties: {
      threshold_percent: {
        type: 'number',
        description:
          'Only report datasets using at least this percentage of a quota or ' +
          'refquota. Omitted, every dataset is reported.',
      },
    },
  },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }, args) {
    const datasets = await firstValueFrom(
      system.client.api.query('pool.dataset.query', [], {
        extra: {
          retrieve_children: true,
          // The client does not declare `referenced`; where it is not returned
          // the refquota percentage is null, never computed against `used`.
          properties: ['used', 'referenced', 'quota', 'refquota'],
        },
      }),
    );
    // Top-level entries only; walking `children` would report datasets twice.
    const rows = datasets.map((dataset) => {
      const quota = quotaLimit(dataset['quota']);
      const refquota = quotaLimit(dataset['refquota']);
      const used = propertyBytes(dataset['used']);
      const referenced = propertyBytes(dataset['referenced']);
      return {
        id: dataset['id'],
        pool: dataset['pool'],
        quota_bytes: quota,
        used_bytes: used,
        quota_used_percent: usedPercent(used, quota),
        refquota_bytes: refquota,
        referenced_bytes: referenced,
        refquota_used_percent: usedPercent(referenced, refquota),
      };
    });
    // No query filter can express a percentage of one property over another.
    const threshold = args['threshold_percent'];
    if (typeof threshold !== 'number') return rows;
    return rows.filter(
      (row) =>
        (row.quota_used_percent !== null && row.quota_used_percent >= threshold) ||
        (row.refquota_used_percent !== null && row.refquota_used_percent >= threshold),
    );
  },
};

/**
 * Which pool holds the system dataset, and where it is mounted.
 *
 * What a null `path` means (unmounted, or no path reported) is not stated by
 * the surface and was not observed, so it is left unsettled rather than
 * guessed. `id`, `basename` and `uuid` are left out because the surface does
 * not state what the last two name; the description names the omission.
 */
export const systemDatasetConfig: ReadOnlyTool = {
  name: 'system_dataset_config',
  description:
    'Which ZFS pool holds the TrueNAS SYSTEM DATASET, and where that dataset is ' +
    "mounted. The system dataset holds middleware's own state — the audit " +
    "databases, service configuration and Samba's private data — and it lives " +
    'on one pool. THE POOL NAMED HERE CANNOT BE EXPORTED OR DETACHED WHILE IT ' +
    'HOLDS THE SYSTEM DATASET, which is the answer to "why will this pool not ' +
    'export". That restriction is middleware behaviour this tool does NOT read ' +
    'and does not verify; what it reports is which pool the setting names. A ' +
    'system has one system dataset, so this returns a single object rather than ' +
    'a list. ' +
    '`pool` is the name of the pool holding it, as the system spelled it. IT ' +
    'JOINS TO `name` IN `storage_pool_status`, which is what connects this ' +
    "setting to that pool's health — a DEGRADED pool holding the system dataset " +
    'is a sharper finding than a DEGRADED pool holding data alone. A `pool` ' +
    'that does NOT appear in `storage_pool_status` is not evidence that the ' +
    'pool is absent: that tool reads the data pools, and the BOOT POOL is not ' +
    'among them, so a system dataset sitting on the boot pool names a pool it ' +
    'will never report. `boot_pool_status` is where the boot pool is reported. ' +
    'The same name is the `pool` field `storage_list_datasets` reports and the ' +
    'value its `pool` argument takes, so it narrows that listing to the ' +
    'datasets on the pool holding the system dataset — see below for what it ' +
    'does not do there. ' +
    '`pool` AND `pool_set` ARE READ TOGETHER OR NOT AT ALL, and reporting the ' +
    'pool without the flag loses the distinction the flag exists for. ' +
    '`pool_set` is whether the system records an EXPLICIT CHOICE of that pool. ' +
    'True is an administrator having chosen it, so the pool is a decision. ' +
    'False is the system recording no such choice, so the pool is one ' +
    'middleware settled on by itself — and a pool nobody committed to must not ' +
    'be relied on to stay where it is. THIS TOOL DOES NOT READ THE SELECTION ' +
    'BEHAVIOUR BEHIND THAT and does not state where an automatic choice would ' +
    'move to or when; the caution follows from what a false records, not from ' +
    'anything measured here. A NULL `pool_set` IS NOT A FALSE — it is the ' +
    'system having reported no value this tool could read as a boolean, and ' +
    "reading it as \"nobody chose\" would report an administrator's decision as " +
    'an accident. ' +
    '`path` is where the system dataset is mounted, as the system spelled it. ' +
    'WHAT A NULL `path` MEANS COULD NOT BE ESTABLISHED. The API declares the ' +
    'field nullable and states nowhere what an explicit null indicates, and no ' +
    'live system was available to settle it. The two readings it might carry — ' +
    'the dataset is not currently mounted, or the system simply reported no ' +
    'path — are NOT distinguished by anything in this result, and this tool ' +
    'will not guess between them. Null also covers a value this tool could not ' +
    'read as text, which is not separated from the explicit null either. SO A ' +
    'NULL `path` IS NOT EVIDENCE that the system dataset is absent, that it is ' +
    'unmounted, or that the pool named above is free to export. ' +
    'EVERY FIELD IS NULL WHERE THE SYSTEM REPORTED NO VALUE THIS TOOL COULD ' +
    'READ, and a null is "this was not established" rather than a default — ' +
    'never a false, never an empty string. ' +
    "WHAT IS NOT REPORTED: middleware's own internal naming for the dataset. " +
    'The row id, the dataset basename and the dataset uuid are all declared by ' +
    'the API and all left out, because the surface states nothing about what ' +
    'either name names and a meaning read off a field name is a guess a caller ' +
    'could not tell from a reading. In particular NOTHING HERE NAMES THE SYSTEM ' +
    'DATASET AS A DATASET: `storage_list_datasets` keys its rows by `id`, no ' +
    'dataset id is reported here, and so the system dataset cannot be picked ' +
    'out of that listing from this result. The `pool` above narrows that ' +
    'listing to the right pool and no further. ' +
    'THIS TOOL ONLY READS. It does not move the system dataset to another pool ' +
    'and it does not list the pools it could be moved to; those are ' +
    '`systemdataset.update` and `systemdataset.pool_choices`, and neither is in ' +
    'this catalog. A configuration that could not be read at all is an error ' +
    'naming what the system said, not a result of nulls.',
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    const answer = await firstValueFrom(system.client.api.call('systemdataset.config'));
    // Guarded so a non-record answer fails naming the read, not a property.
    const config = recordOrNull(answer);
    if (config === null) {
      throw new Error('systemdataset.config did not answer with a system dataset configuration');
    }
    return {
      pool: textOrNull(config['pool']),
      // Whether the pool is an administrator's choice or middleware's default.
      pool_set: booleanOrNull(config['pool_set']),
      path: textOrNull(config['path']),
    };
  },
};

/**
 * The most descendants `dataset_permissions` reports. Each costs two further
 * calls (`filesystem.stat`, `filesystem.getacl`), so the opt-in alone does not
 * bound a pool holding hundreds; the limit is returned as `children_limit`.
 */
const CHILDREN_LIMIT = 50;

const NO_MOUNTPOINT = 'the dataset reports no mountpoint, so there is no path to read';

/**
 * For ZFS's `none` and `legacy` mountpoints. Neither is a path, so neither is
 * read: a call with one would fail and look like a read that went wrong.
 */
const MOUNTPOINT_NOT_A_PATH =
  'the dataset reports a mountpoint that is not an absolute path, so there is ' +
  'no path to read';

interface OwnershipSection {
  unavailable: string | null;
  uid: number | null;
  gid: number | null;
  user: string | null;
  group: string | null;
  mode_octal: string | null;
  is_mountpoint: boolean | null;
}

interface AclSection {
  unavailable: string | null;
  acl_type: string | null;
  acl_beyond_mode: boolean | null;
}

interface DatasetPermissions {
  id: string | null;
  type: string | null;
  mountpoint: string | null;
  ownership: OwnershipSection;
  acl: AclSection;
}

/** An unread section, every field spelled out as null: `undefined` would drop the key. */
function unreadOwnership(reason: string): OwnershipSection {
  return {
    unavailable: reason,
    uid: null,
    gid: null,
    user: null,
    group: null,
    mode_octal: null,
    is_mountpoint: null,
  };
}

/** {@link unreadOwnership} for the ACL half. */
function unreadAcl(reason: string): AclSection {
  return { unavailable: reason, acl_type: null, acl_beyond_mode: null };
}

/**
 * The permission bits as four octal digits: the leading one carries setuid,
 * setgid and sticky (`2770`). The file-type bits above them are masked off.
 * A value outside 32 bits is null rather than masked, because JavaScript's
 * bitwise operators would truncate it to plausible-looking digits.
 */
function modeOctal(value: unknown): string | null {
  const raw = numberOrNull(value);
  if (raw === null || !Number.isInteger(raw) || raw < 0 || raw > 0xffffffff) return null;
  return (raw & 0o7777).toString(8).padStart(4, '0');
}

/**
 * The ownership section, from `filesystem.stat`. An unread field is null, never
 * a permissive default, because a caller acts on a permission by writing. A
 * failed read is this section's `unavailable`, not the tool's error.
 */
async function ownershipOf(system: SystemHandle, path: string): Promise<OwnershipSection> {
  try {
    const answer = await firstValueFrom(system.client.api.call('filesystem.stat', [path]));
    const stat = recordOrNull(answer);
    if (stat === null) return unreadOwnership('filesystem.stat did not answer with a record');
    return {
      unavailable: null,
      uid: numberOrNull(stat['uid']),
      // Never derived from the uid: an app's user is routinely uid 3100, gid 3003.
      gid: numberOrNull(stat['gid']),
      user: textOrNull(stat['user']),
      group: textOrNull(stat['group']),
      mode_octal: modeOctal(stat['mode']),
      // Qualifies both sections: an unmounted dataset still has a directory at
      // its mountpoint, and a `stat` there answers about that directory.
      is_mountpoint: booleanOrNull(stat['is_mountpoint']),
    };
  } catch (reason) {
    return unreadOwnership(errorText(reason));
  }
}

/**
 * The ACL section, from `filesystem.getacl`. `acl_beyond_mode` is `trivial`
 * negated (a trivial ACL is one the mode bits express in full), null where
 * unread. `filesystem.stat`'s `acl` boolean is not used: the surface does not
 * state what it means. The ACL's owner fields repeat the ownership section.
 */
async function aclOf(system: SystemHandle, path: string): Promise<AclSection> {
  try {
    const answer = await firstValueFrom(system.client.api.call('filesystem.getacl', [path]));
    const acl = recordOrNull(answer);
    if (acl === null) return unreadAcl('filesystem.getacl did not answer with a record');
    const trivial = booleanOrNull(acl['trivial']);
    return {
      unavailable: null,
      acl_type: textOrNull(acl['acltype']),
      acl_beyond_mode: trivial === null ? null : !trivial,
    };
  } catch (reason) {
    return unreadAcl(errorText(reason));
  }
}

/**
 * A row's id, or `''` as a sentinel for matching and sorting only: it never
 * reaches a result, and it matches no descendant prefix.
 */
function datasetId(row: Record<string, unknown>): string {
  return textOrNull(row['id']) ?? '';
}

/**
 * One dataset's permissions. A volume (no mountpoint) or a `none`/`legacy`
 * mountpoint is an answer, not a failure: both sections say why nothing was read.
 */
async function permissionsOf(
  system: SystemHandle,
  row: Record<string, unknown>,
): Promise<DatasetPermissions> {
  const id = textOrNull(row['id']);
  const type = textOrNull(row['type']);
  const mountpoint = textOrNull(row['mountpoint']);
  const path = mountpoint !== null && mountpoint.startsWith('/') ? mountpoint : null;
  if (path === null) {
    const reason = mountpoint === null ? NO_MOUNTPOINT : MOUNTPOINT_NOT_A_PATH;
    return { id, type, mountpoint, ownership: unreadOwnership(reason), acl: unreadAcl(reason) };
  }
  const [ownership, acl] = await Promise.all([ownershipOf(system, path), aclOf(system, path)]);
  return { id, type, mountpoint, ownership, acl };
}

const DATASET_PERMISSIONS_RESULT_GUIDANCE =
  '`dataset` is the dataset that was asked about. `children` is every dataset ' +
  'beneath it — at ANY depth, not just its immediate children — and is NULL ' +
  'rather than empty when `include_children` was not asked for. ' +
  '`children_limit` is the cap that was applied and `children_truncated` says ' +
  'whether it was reached; all three are null when children were not asked ' +
  'for. A TRUNCATED LIST IS NOT EVIDENCE ABOUT THE DATASETS MISSING FROM IT — ' +
  'the descendants are ordered by id and the ones past the cap were never ' +
  'read. A DESCENDANT WHOSE OWN ID COULD NOT BE READ IS LEFT OUT AND COUNTED ' +
  'NOWHERE: nothing establishes that such a row is beneath this dataset, it ' +
  'does not reach `children`, and it does NOT set `children_truncated`. So an ' +
  'empty list rules out only that this tool matched a descendant — it is not ' +
  'proof that the dataset has none. ' +
  '`id` is the dataset id, and it is the same `id` `storage_list_datasets` ' +
  'reports. `type` is what the dataset is, as the system spelled it. ' +
  '`mountpoint` is the path the permissions below were read FROM, as the ' +
  'system spelled it. ' +
  '`ownership` and `acl` ARE TWO SEPARATE READS OF THAT PATH AND THEY FAIL ' +
  'SEPARATELY. Each carries its own `unavailable`: null means the read was ' +
  'made, and any other value is why it was not, in which case EVERY OTHER ' +
  'FIELD OF THAT SECTION IS NULL. A dataset that names no path to read — a ' +
  'volume, or a filesystem whose mountpoint is `none` or `legacy` — has both ' +
  'sections unavailable saying so, and that is an answer rather than a ' +
  'failure; `type` is what tells a volume apart from an unmounted filesystem. ' +
  '`uid` and `gid` are the numeric owner and owning group. THE GID IS READ ON ' +
  'ITS OWN AND IS NEVER DERIVED FROM THE UID: they routinely differ, and a ' +
  'TrueNAS local user created for an app can be uid 3100 with gid 3003. ' +
  '`user` and `group` are the names the system resolved those numbers to. A ' +
  'NULL NAME BESIDE A NUMBER IS NOT A MISSING OWNER — the number is the owner, ' +
  'and the name is null both where no account or group on the system answers ' +
  'to that number and where the system reported no name this tool could read, ' +
  'which are NOT separated here. A null NUMBER is the separate case that the ' +
  'read did not establish an owner at all, and it says nothing about who owns ' +
  'the path. ' +
  '`mode_octal` is the permission bits as FOUR octal digits, so `0700` and ' +
  '`0750` are distinguishable at a glance. The leading digit is not padding: ' +
  'it carries setuid, setgid and the sticky bit, so a setgid directory reads ' +
  '`2770`. THE FILE-TYPE BITS A POSIX `stat` CARRIES IN THE SAME NUMBER ARE ' +
  'NOT REPORTED — what the dataset is, is `type`. ' +
  '`is_mountpoint` QUALIFIES BOTH SECTIONS, not just the one it sits in. False ' +
  'means the path was read but is not a mount point, so everything reported ' +
  'from it is THE DIRECTORY SITTING AT THAT PATH rather than the root of the ' +
  'dataset — which is what an unmounted dataset looks like from here, and is ' +
  'otherwise indistinguishable from a mounted one. THAT REACHES THE ACL ' +
  'ANSWER TOO: the ACL is read from the same path, so `acl_type` and ' +
  '`acl_beyond_mode` beside a false here describe that directory and not the ' +
  'dataset. Null is not a false: it is the system having reported no value ' +
  'this tool could read, and it is not evidence either way — including about ' +
  'the ACL. ' +
  '`acl_type` is the system\'s OWN WORD for the kind of ACL, passed through ' +
  'exactly as spelled and mapped onto nothing. At the time of writing the ' +
  'surface names `NFS4`, `POSIX1E` and `DISABLED`; a word not among those is ' +
  'still reported as it arrived rather than being translated or dropped. ' +
  '`acl_beyond_mode` is whether the path carries an ACL saying anything the ' +
  'mode bits do not. False means the mode bits are the whole story. A NULL IS ' +
  'NEVER A FALSE: it is "this was not established", and reading it as false ' +
  'would report an unread ACL as an absent one. ' +
  'NO NULL IN THIS RESULT IS A PERMISSIVE ANSWER. Every field is null where ' +
  'nothing was read, and a null mode is not `0777`, a null `acl_beyond_mode` ' +
  'is not "no ACL", and a null owner name is not "unowned". ' +
  'WHAT IS NOT REPORTED, all of it deliberately: the ACL ENTRIES themselves — ' +
  'this tool reports which kind of ACL is in force and whether one is there, ' +
  'and never who it grants what; the `acl` boolean `filesystem.stat` also ' +
  'carries, because the surface states nowhere what it means and the answer ' +
  'above comes from the ACL read\'s own `trivial` instead; the owner fields ' +
  'the ACL read repeats, since `ownership` is the one derivation of those; and ' +
  "the dataset's own `acltype` and `aclmode` ZFS PROPERTIES, which are the " +
  'dataset\'s configuration rather than what the path actually reports. ' +
  'Nothing here says the times, size, inode or ZFS attributes of the path.';

export const datasetPermissions: ReadOnlyTool = {
  name: 'dataset_permissions',
  description:
    "Who owns a dataset's mountpoint, what its permission bits are, and which " +
    'kind of ACL it carries — the three facts that decide whether a service ' +
    'running as a given uid can actually read and write there, without needing ' +
    'a shell. `storage_list_datasets` reports space and mountpoints and says ' +
    'nothing about any of this. ' +
    'Takes ONE dataset, named by the `id` `storage_list_datasets` reports, e.g. ' +
    '"tank/apps/postgres". A DATASET THAT DOES NOT EXIST IS AN ERROR NAMING ' +
    'IT, never an empty result: a dataset that is not there and a dataset ' +
    'nobody can write to are opposite answers. ' +
    'THE DATASET\'S OWN MOUNTPOINT IS THE UNIT. This tool does not report the ' +
    'permissions of arbitrary paths inside a dataset, and a file written under ' +
    'the mountpoint can be owned by someone else entirely. ' +
    '`include_children` also reports every dataset beneath it, and defaults ' +
    'FALSE because each dataset reported costs two further reads on the system ' +
    'being asked. When it is given, at most a fixed number of descendants are ' +
    'reported and the result says which number and whether it was reached. ' +
    'THIS TOOL ONLY READS. `dataset_set_permissions` changes the owner, group ' +
    'and mode it reports, and can strip an ACL. Beyond the one entry ' +
    "`app_install`'s `grant_access` adds, NO TOOL IN THIS CATALOG WRITES ACL " +
    'ENTRIES; that belongs to a person in the UI or a shell. ' +
    'IT ALSO STATES NO VERDICT. Whether a mode or an owner is CORRECT for a ' +
    'given application is the caller\'s judgement; this tool reports what is ' +
    'there. In particular it does NOT say whether a `chmod` would be accepted: ' +
    "that depends on the dataset's `aclmode` property, which this tool does " +
    'not report and nothing in this catalog does — so an NFSv4 ACL reported ' +
    'here is a reason to check, not a proof that the mode is fixed. Share-level ' +
    'permissions are a different question again and `share_access` is what ' +
    'answers it.',
  resultGuidance: DATASET_PERMISSIONS_RESULT_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      dataset: {
        type: 'string',
        description:
          'The dataset to report on, by the `id` `storage_list_datasets` ' +
          'reports, e.g. "tank/apps/postgres".',
      },
      include_children: {
        type: 'boolean',
        description:
          'Also report every dataset beneath it, at any depth. Default false. ' +
          'Each dataset reported costs two further reads on the system, so ' +
          'the number of descendants reported is capped; the cap and whether ' +
          'it was reached come back with the result.',
      },
    },
    required: ['dataset'],
  },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }, args) {
    const dataset = args['dataset'];
    if (typeof dataset !== 'string' || dataset.length === 0) {
      throw new Error('"dataset" is required');
    }
    // Strict: a truthy string read as true would walk a whole pool.
    const requested = args['include_children'];
    if (requested != null && typeof requested !== 'boolean') {
      throw new Error('"include_children" must be a boolean');
    }
    const wantChildren = requested === true;
    // `retrieve_children` makes the middleware walk the tree, so a listing of
    // every dataset needs it; a read naming one dataset by id passes false.
    // An unfiltered read without the walk is not relied on to return more than
    // the pool roots. `properties` is empty: `id`, `type` and `mountpoint` are
    // entry fields, not ZFS properties.
    const rows = await firstValueFrom(
      wantChildren
        ? system.client.api.query('pool.dataset.query', [], {
            extra: { retrieve_children: true, properties: [] },
          })
        : system.client.api.query('pool.dataset.query', [['id', '=', dataset]], {
            extra: { retrieve_children: false, properties: [] },
          }),
    );
    // Matched on the response: an unrecognised filter is dropped, not refused,
    // so a filter that did not apply returns the whole table.
    const named = rows.find((row) => textOrNull(row['id']) === dataset);
    if (named === undefined) {
      throw new Error(`Dataset "${dataset}" does not exist`);
    }
    // Top-level rows only, matched on the id prefix. A row whose id could not
    // be read is not matched and leaves no trace; the guidance says so.
    const descendants = wantChildren
      ? rows
          .filter((row) => datasetId(row).startsWith(`${dataset}/`))
          .sort((left, right) => datasetId(left).localeCompare(datasetId(right)))
      : [];
    const reported = descendants.slice(0, CHILDREN_LIMIT);
    const [self, children] = await Promise.all([
      permissionsOf(system, named),
      Promise.all(reported.map((row) => permissionsOf(system, row))),
    ]);
    return {
      dataset: self,
      // Null where not asked, so an empty list means "matched no descendant".
      children: wantChildren ? children : null,
      children_limit: wantChildren ? CHILDREN_LIMIT : null,
      children_truncated: wantChildren ? descendants.length > reported.length : null,
    };
  },
};

const BOOT_POOLS: readonly string[] = ['boot-pool', 'freenas-boot'];

/**
 * Refuses a dataset that is the system's own, or beneath one: anything in a
 * boot pool, and a reserved name directly under a pool with everything under
 * it. Made in the parse, so the refusal comes before any read or call.
 */
function refuseSystemOwned(
  dataset: string,
  managed = 'its properties are managed by TrueNAS, so this tool does not change them',
): void {
  const [pool = '', child] = dataset.split('/');
  let owner: string | null = null;
  if (BOOT_POOLS.includes(pool)) owner = pool;
  else if (child !== undefined && RESERVED_DATASET_NAMES.includes(child)) owner = `${pool}/${child}`;
  if (owner === null) return;
  throw new Error(
    `"${dataset}" ${owner === dataset ? 'is' : `is inside "${owner}", which is`} a dataset TrueNAS keeps for ` +
      `its own use, not one of yours: ${managed}`,
  );
}

const SYSTEM_OWNED_SENTENCE =
  'A DATASET THE SYSTEM KEEPS FOR ITS OWN USE FAILS THE PLAN before anything is read: every dataset in a boot ' +
  'pool (`boot-pool`, `freenas-boot`), and the apps and system datasets directly under a pool (`.ix-apps`, ' +
  '`ix-apps`, `ix-applications`, `.system`) with everything beneath them, whose properties TrueNAS manages. ';

const QUOTA_ARGS = { quota: 'quota_bytes', refquota: 'refquota_bytes' } as const;

type QuotaKind = keyof typeof QUOTA_ARGS;

/** The middleware's create and update models take a `quota` or `refquota` of 0, null or at least 1 GiB. */
const LIMIT_FLOOR = 1024 ** 3;

/** Refuses a limit between 1 and {@link LIMIT_FLOOR}; `target` names the dataset in the message. */
function refuseUnderLimitFloor(key: string, kind: QuotaKind, value: number, target: string): void {
  if (value > 0 && value < LIMIT_FLOOR) {
    throw new Error(
      `"${key}" is ${bytesText(value)}, and TrueNAS refuses a \`${kind}\` under ${bytesText(LIMIT_FLOOR)} ` +
        `on ${target} (read from the TrueNAS implementation, not this API surface). Pass 0 for no limit, ` +
        `or ${LIMIT_FLOOR} or more`,
    );
  }
}

/** A limit not passed is absent; null is a value sent, meaning "no limit" as `0` does. */
interface QuotaRequest {
  dataset: string;
  limits: Partial<Record<QuotaKind, number | null>>;
}

function parseQuotaRequest(args: Record<string, unknown>): QuotaRequest {
  const dataset = args['dataset'];
  if (typeof dataset !== 'string' || dataset === '') {
    throw new Error('"dataset" is required and must be a dataset name, such as "tank/media"');
  }
  refuseSystemOwned(dataset);
  const limits: QuotaRequest['limits'] = {};
  for (const kind of Object.keys(QUOTA_ARGS) as QuotaKind[]) {
    const key = QUOTA_ARGS[kind];
    const value = args[key];
    if (value === undefined) continue;
    if (value !== null && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)) {
      throw new Error(`"${key}" must be a whole number of bytes, 0 or more, or null`);
    }
    if (value !== null) refuseUnderLimitFloor(key, kind, value, 'a dataset');
    limits[kind] = value;
  }
  if (Object.keys(limits).length === 0) {
    throw new Error('Nothing to change: pass at least one of quota_bytes, refquota_bytes');
  }
  return { dataset, limits };
}

/** One builder, so the plan step names exactly the call `execute` makes. */
function quotaUpdateParams(request: QuotaRequest): CallParams<ApiSurface, 'pool.dataset.update'> {
  return [request.dataset, { ...request.limits }];
}

function quotaArgs(limits: QuotaRequest['limits']): Record<string, number | null> {
  return Object.fromEntries(
    (Object.keys(limits) as QuotaKind[]).map((kind) => [QUOTA_ARGS[kind], limits[kind] ?? null]),
  );
}

function limitText(limit: number | null): string {
  if (limit === null) return 'a value that could not be read';
  return limit === 0 ? 'no limit' : bytesText(limit);
}

const QUOTA_CAPS: Record<QuotaKind, { caps: string; usage: 'used' | 'referenced' }> = {
  quota: { caps: '`used`, the dataset together with its descendants and snapshots', usage: 'used' },
  refquota: { caps: '`referenced`, the data the dataset itself holds alone', usage: 'referenced' },
};

const BELOW_USAGE_SOURCE = 'read from the OpenZFS implementation, not from this API surface';

/**
 * One limit's plan sentence. A limit below usage fails the plan, because ZFS's
 * set-checks answer `ENOSPC` for it; a limit equal to usage is accepted and
 * warned about. An unread usage is stated, since silence reads as "there is room".
 */
function limitSentence(
  dataset: string,
  kind: QuotaKind,
  sent: number | null,
  row: Record<string, unknown>,
): string {
  const { caps, usage } = QUOTA_CAPS[kind];
  const current = quotaLimit(row[kind]);
  const used = propertyBytes(row[usage]);
  const wanted = sent ?? 0;
  if (wanted > 0 && used !== null && wanted < used) {
    throw new Error(
      `The new ${kind} for dataset "${dataset}", ${bytesText(wanted)}, is below its current \`${usage}\` ` +
        `of ${bytesText(used)}, and ZFS refuses a ${kind} below what the dataset already holds ` +
        `(${BELOW_USAGE_SOURCE}). To stop further writes, set it to the current \`${usage}\` or above`,
    );
  }
  const spelled = sent === null ? 'null' : String(sent);
  const usageText = used === null ? `its current \`${usage}\` could not be read` : `it currently has ${bytesText(used)} \`${usage}\``;
  let effect = '';
  if (current === wanted) {
    effect = ' It already holds that limit, so this changes nothing for it and is not an error.';
  }
  if (wanted > 0 && used === null) {
    effect +=
      ` ZFS refuses a ${kind} below what the dataset already holds (${BELOW_USAGE_SOURCE}), and that ` +
      'usage could not be read, so the call may be rejected.';
  } else if (wanted > 0 && wanted === used) {
    effect +=
      ` THE NEW ${kind.toUpperCase()} IS EXACTLY WHAT THE DATASET ALREADY HOLDS, SO WRITES THAT ADD ` +
      `TO ITS \`${usage}\` WILL FAIL` +
      `${kind === 'quota' ? ', in the dataset and in every descendant,' : ''} until space is freed or ` +
      'the limit is raised. If the dataset has grown by the time this is confirmed, ZFS refuses ' +
      `the change instead (${BELOW_USAGE_SOURCE}).`;
  }
  return (
    ` \`${kind}\` (caps ${caps}): now ${limitText(current)}; will be ` +
    `${wanted === 0 ? `no limit (sent as ${spelled})` : bytesText(wanted)}; ${usageText}.${effect}`
  );
}

/**
 * A one-dataset read's options (no walk: the dataset is named by id). Shared
 * by the read and any plan step naming it.
 */
function datasetReadOptions(properties: string[]): { extra: Record<string, unknown> } {
  return { extra: { retrieve_children: false, properties } };
}

/** The dataset named, matched by id on the response, or null. A failed read rejects. */
async function datasetRow(
  ctx: ToolContext,
  dataset: string,
  properties: string[],
): Promise<Record<string, unknown> | null> {
  const rows = await firstValueFrom(
    ctx.system.client.api.query('pool.dataset.query', [['id', '=', dataset]], datasetReadOptions(properties)),
  );
  return rows.map(recordOrNull).find((held) => held !== null && textOrNull(held['id']) === dataset) ?? null;
}

/** The dataset row, failing the plan where it could not be read or is not there. */
async function readPlannedDataset(
  ctx: ToolContext,
  dataset: string,
  properties: string[],
): Promise<Record<string, unknown>> {
  let row: Record<string, unknown> | null;
  try {
    row = await datasetRow(ctx, dataset, properties);
  } catch (reason) {
    throw new Error(
      `Dataset "${dataset}" could not be read (pool.dataset.query failed: ${errorText(reason)}), so nothing is planned`,
    );
  }
  if (row === null) {
    throw new Error(
      `Dataset "${dataset}" does not exist on this system — \`storage_list_datasets\` reports each ` +
        "dataset's `id`, which is the name this takes",
    );
  }
  return row;
}

const DATASET_SET_QUOTA_GUIDANCE =
  '`dataset` is the dataset named. `requested` is exactly what was passed, under the ' +
  "arguments' own names. `quota_bytes` and `refquota_bytes` are both limits as the " +
  'response the update itself answered with states them — never copied from the request ' +
  '— read the way `datasets_quota_report` reads them: `0` is no limit of that kind, and ' +
  'null is a limit that could not be read, which is NOT "no limit". Both are reported ' +
  'whichever was sent. `used_bytes` and `referenced_bytes` are the usage each limit caps, ' +
  'off the same response, and null where it carried no value this tool could read; ' +
  '`referenced` is not a field the API declares, so a null there is ordinary and is not ' +
  'evidence of anything about the dataset. `confirmed` is whether every limit sent reads ' +
  'back as sent, a null sent comparing as `0`: true is the system reporting back what was ' +
  'asked for; FALSE IS NOT A SUCCESS — the call did not reject and a limit was stored as ' +
  'something else; and null is a response in which a limit sent could not be read back ' +
  'and none read back as different.';

export const datasetSetQuota: MutatingTool = {
  name: 'dataset_set_quota',
  description:
    "Sets, changes or removes one ZFS dataset's `quota`, its `refquota`, or both, on " +
    'this TrueNAS system. Two-phase: called without a confirmation_token it returns a plan ' +
    'for user approval; called with one it sends the change. `dataset` is the dataset\'s ' +
    'full name, as `storage_list_datasets` and `datasets_quota_report` report it in `id`; ' +
    'a name the system does not list fails the plan, naming it. ' +
    SYSTEM_OWNED_SENTENCE +
    '`quota_bytes` and `refquota_bytes` are limits in bytes, and at least one is required; ONLY THE LIMITS ' +
    'PASSED ARE SENT. `0` and null both REMOVE that limit. The two limits cap different ' +
    'things, as `datasets_quota_report` describes: `quota` caps `used`, the dataset with ' +
    'its descendants and snapshots, and `refquota` caps `referenced`, the data the dataset ' +
    'itself holds alone. THE PLAN STATES EACH LIMIT AS IT IS NOW, AS IT WILL BE, AND THE ' +
    'USAGE IT CAPS, in bytes and in binary units, so wherever the current limit could be ' +
    'read the call that undoes this is in the plan. A VOLUME FAILS THE PLAN: `quota` and ' +
    '`refquota` are filesystem properties, and a dataset whose type could not be read is ' +
    'planned with a sentence saying the call may be rejected. A LIMIT BELOW THE USAGE IT ' +
    'CAPS FAILS THE PLAN, naming both, because ZFS refuses one (read from the OpenZFS ' +
    'implementation, not from this API surface); where that usage could not be read, the ' +
    'plan says instead that the call may be rejected. A LIMIT EXACTLY AT THAT USAGE IS ACCEPTED ' +
    'AND THE PLAN SAYS WRITES WILL THEN FAIL — that is how a quota stops a runaway writer. ' +
    "ZFS also refuses a `quota` below the dataset's reservation, and a `refquota` below its " +
    'refreservation, neither of which this tool reads; the call is then rejected. The ' +
    'current values are read when the plan is made and not ' +
    'again, so a dataset that grows before confirmation can still have the change ' +
    'refused. Setting a limit the dataset already holds is not an error, unless its usage ' +
    'has already passed that limit, which fails the plan as above. This tool does ' +
    'not set the quota warning or critical alert thresholds, per-user or per-group ' +
    "quotas, reservations, or a volume's size. `destructiveness` is `reversible`: nothing " +
    'is deleted, and sending back the old values the plan names puts the limits back — ' +
    'BUT ONLY WHILE THE USAGE EACH CAPS IS STILL AT OR BELOW THE OLD VALUE. A dataset that ' +
    'grows past an old limit after it was raised or removed cannot be given it back, by ' +
    'this tool or by ZFS.',
  resultGuidance: DATASET_SET_QUOTA_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      dataset: {
        type: 'string',
        description: 'The dataset\'s full name, e.g. "tank/media", as `storage_list_datasets` reports it in `id`.',
      },
      quota_bytes: {
        oneOf: [{ type: 'integer', minimum: 0 }, { type: 'null' }],
        description:
          'The new `quota`, in bytes: caps the dataset with its descendants and snapshots. 0 or null removes it; ' +
          'any other value must be at least 1073741824 (1 GiB), which TrueNAS requires.',
      },
      refquota_bytes: {
        oneOf: [{ type: 'integer', minimum: 0 }, { type: 'null' }],
        description:
          'The new `refquota`, in bytes: caps the data the dataset itself holds. 0 or null removes it; any other ' +
          'value must be at least 1073741824 (1 GiB), which TrueNAS requires.',
      },
    },
    // "At least one limit" is enforced by the parse: some hosts refuse a
    // combinator at the root of an input schema, taking down the whole catalog.
    required: ['dataset'],
  },
  requiredRole: Role.Full,
  mutating: true,
  destructiveness: 'reversible',
  normalizeArgs(rawArgs) {
    const { dataset, limits } = parseQuotaRequest(rawArgs);
    return { dataset, ...quotaArgs(limits) };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const request = parseQuotaRequest(rawArgs);
    const { dataset, limits } = request;
    const row = await readPlannedDataset(ctx, dataset, ['used', 'referenced', 'quota', 'refquota']);
    // ZFS refuses these limits on a volume, so the plan does; an unreadable
    // type refuses nothing and is stated.
    const type = textOrNull(row['type']);
    if (type === 'VOLUME') {
      throw new Error(
        `Dataset "${dataset}" is a volume, and \`quota\` and \`refquota\` are filesystem properties ` +
          "that ZFS does not set on one — a volume's size is its `volsize`, which this tool does not change",
      );
    }
    const typeNote =
      type === null
        ? ' Whether this dataset is a filesystem could not be read; ZFS does not set these limits on a ' +
          'volume, so the call may be rejected.'
        : '';
    const sentences = (Object.keys(limits) as QuotaKind[])
      .map((kind) => limitSentence(dataset, kind, limits[kind] ?? null, row))
      .join('');
    return [
      {
        method: 'pool.dataset.update',
        params: quotaUpdateParams(request),
        description:
          `Set limits on dataset "${dataset}". Only ${Object.keys(limits).join(' and ')} ` +
          `${Object.keys(limits).length === 1 ? 'is' : 'are'} sent.${typeNote}${sentences} The current values ` +
          'and usage were read when this plan was made and are not read again.',
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const request = parseQuotaRequest(rawArgs);
    const { dataset, limits } = request;
    const updated: unknown = await firstValueFrom(
      ctx.system.client.api.call('pool.dataset.update', quotaUpdateParams(request)),
    );
    // Read off the updated dataset the call answers with, never the request.
    const held = recordOrNull(updated);
    const quota = held === null ? null : quotaLimit(held['quota']);
    const refquota = held === null ? null : quotaLimit(held['refquota']);
    const sent = Object.fromEntries(
      (Object.keys(limits) as QuotaKind[]).map((kind) => [kind, limits[kind] ?? 0]),
    );
    return {
      dataset,
      requested: quotaArgs(limits),
      quota_bytes: quota,
      used_bytes: held === null ? null : propertyBytes(held['used']),
      refquota_bytes: refquota,
      referenced_bytes: held === null ? null : propertyBytes(held['referenced']),
      confirmed: agreement(sent, { quota, refquota }),
    };
  },
};

type DatasetUpdate = CallParams<ApiSurface, 'pool.dataset.update'>[1];

/**
 * A property belongs here if changing it loses no data and setting it back
 * undoes it. `readonly` (disruptive) and `snapdir` (exposes snapshot contents)
 * pass, and their plans warn.
 */
const SETTABLE_PROPERTIES = [
  'compression',
  'atime',
  'recordsize',
  'snapdir',
  'exec',
  'readonly',
] as const satisfies readonly (keyof DatasetUpdate)[];

type SettableProperty = (typeof SETTABLE_PROPERTIES)[number];

type EnumProperty = Exclude<SettableProperty, 'recordsize'>;

/**
 * A `Record` over each declared union, so a value the client adds or drops
 * fails to compile. The union is the oldest surface's, so a newer system may
 * accept a value refused here: the conservative direction for a write.
 */
const DECLARED_VALUES: { [P in EnumProperty]: Record<NonNullable<DatasetUpdate[P]>, true> } = {
  compression: {
    'ON': true,
    'OFF': true,
    'LZ4': true,
    'GZIP': true,
    'GZIP-1': true,
    'GZIP-9': true,
    'ZSTD': true,
    'ZSTD-FAST': true,
    'ZLE': true,
    'LZJB': true,
    'ZSTD-1': true,
    'ZSTD-2': true,
    'ZSTD-3': true,
    'ZSTD-4': true,
    'ZSTD-5': true,
    'ZSTD-6': true,
    'ZSTD-7': true,
    'ZSTD-8': true,
    'ZSTD-9': true,
    'ZSTD-10': true,
    'ZSTD-11': true,
    'ZSTD-12': true,
    'ZSTD-13': true,
    'ZSTD-14': true,
    'ZSTD-15': true,
    'ZSTD-16': true,
    'ZSTD-17': true,
    'ZSTD-18': true,
    'ZSTD-19': true,
    'ZSTD-FAST-1': true,
    'ZSTD-FAST-2': true,
    'ZSTD-FAST-3': true,
    'ZSTD-FAST-4': true,
    'ZSTD-FAST-5': true,
    'ZSTD-FAST-6': true,
    'ZSTD-FAST-7': true,
    'ZSTD-FAST-8': true,
    'ZSTD-FAST-9': true,
    'ZSTD-FAST-10': true,
    'ZSTD-FAST-20': true,
    'ZSTD-FAST-30': true,
    'ZSTD-FAST-40': true,
    'ZSTD-FAST-50': true,
    'ZSTD-FAST-60': true,
    'ZSTD-FAST-70': true,
    'ZSTD-FAST-80': true,
    'ZSTD-FAST-90': true,
    'ZSTD-FAST-100': true,
    'ZSTD-FAST-500': true,
    'ZSTD-FAST-1000': true,
    'INHERIT': true,
  },
  atime: { ON: true, OFF: true, INHERIT: true },
  snapdir: { DISABLED: true, VISIBLE: true, HIDDEN: true, INHERIT: true },
  exec: { ON: true, OFF: true, INHERIT: true },
  readonly: { ON: true, OFF: true, INHERIT: true },
};

const FILESYSTEM_ONLY: ReadonlySet<SettableProperty> = new Set(['atime', 'recordsize', 'snapdir', 'exec']);

const NEW_WRITES_ONLY: ReadonlySet<SettableProperty> = new Set(['compression', 'recordsize']);

/** ZFS's source names, not declared by the surface (unconfirmed). */
const NOT_LOCAL_SOURCES: ReadonlySet<string> = new Set(['INHERITED', 'DEFAULT']);

interface PropertyRequest {
  dataset: string;
  property: SettableProperty;
  value: string;
}

function parsePropertyRequest(args: Record<string, unknown>): PropertyRequest {
  const dataset = args['dataset'];
  if (typeof dataset !== 'string' || dataset === '') {
    throw new Error('"dataset" is required and must be a dataset name, such as "tank/media"');
  }
  refuseSystemOwned(dataset);
  const property = args['property'];
  if (typeof property !== 'string' || !(SETTABLE_PROPERTIES as readonly string[]).includes(property)) {
    throw new Error(
      `"property" must be one of ${SETTABLE_PROPERTIES.join(', ')}; sync, deduplication, checksum, copies, ` +
        'acltype and aclmode are deliberately not set by this tool',
    );
  }
  const value = args['value'];
  if (typeof value !== 'string' || value === '') {
    throw new Error('"value" is required and must be a value for the property, or INHERIT');
  }
  const settable = property as SettableProperty;
  if (settable === 'recordsize') {
    if (value === 'INHERIT') {
      throw new Error(
        '`recordsize` is override-only here: the API declares it a plain string and does not state that it ' +
          'accepts INHERIT, so pass a size from the system\'s own record size choices',
      );
    }
  } else if (!Object.hasOwn(DECLARED_VALUES[settable], value)) {
    throw new Error(
      `"${value}" is not a value of \`${settable}\`; it accepts ${Object.keys(DECLARED_VALUES[settable]).join(', ')}`,
    );
  }
  return { dataset, property: settable, value };
}

/** The cast: the value was checked by the parse or the plan, which a computed key cannot carry. */
function propertyUpdateParams(request: PropertyRequest): CallParams<ApiSurface, 'pool.dataset.update'> {
  return [request.dataset, { [request.property]: request.value } as DatasetUpdate];
}

interface PropertyReading {
  value: string | null;
  source: string | null;
}

/** Reads `value`, not `parsed`, so a value this catalog does not list is still reported. */
function propertyReading(row: Record<string, unknown> | null, property: SettableProperty): PropertyReading {
  const held = row === null ? null : recordOrNull(row[property]);
  return {
    value: held === null ? null : textOrNull(held['value']),
    source: held === null ? null : textOrNull(held['source']),
  };
}

/**
 * Whether a reading is the state asked for: the value set locally, or for
 * INHERIT a value not set locally. Null where the reading settles neither.
 */
function readingMatches(requested: string, reading: PropertyReading): boolean | null {
  const source = reading.source?.toUpperCase() ?? null;
  if (requested === 'INHERIT') {
    if (source === null) return null;
    if (NOT_LOCAL_SOURCES.has(source)) return true;
    return source === 'LOCAL' ? false : null;
  }
  // ZFS reports these values in lower case where the API takes upper case, so
  // the comparison ignores letter case; the value is still reported as spelled.
  if (reading.value !== null && reading.value.toUpperCase() !== requested.toUpperCase()) return false;
  if (source !== null && NOT_LOCAL_SOURCES.has(source)) return false;
  // Any other source — `RECEIVED`, `TEMPORARY` — is neither the setting landing
  // nor plainly its absence, so it settles nothing.
  return reading.value === null || source !== 'LOCAL' ? null : true;
}

function readingText(reading: PropertyReading): string {
  const value = reading.value ?? 'a value that could not be read';
  const source = reading.source === null ? 'a source that could not be read' : `source ${reading.source}`;
  return `${value} (${source})`;
}

/**
 * Refuses a `recordsize` not in the system's own list; an unreadable list
 * refuses too. Plan-time only, so not a step. `row` gives the pool (for
 * `dataset_create`, the parent's).
 */
async function checkRecordsize(
  ctx: ToolContext,
  row: Record<string, unknown>,
  request: { dataset: string; value: string },
): Promise<void> {
  const pool = textOrNull(row['pool']);
  let choices: string[] | null;
  try {
    choices = textList(
      await firstValueFrom(ctx.system.client.api.call('pool.dataset.recordsize_choices', pool === null ? [] : [pool])),
    );
  } catch (reason) {
    throw new Error(
      `The record sizes this system accepts could not be read (pool.dataset.recordsize_choices failed: ` +
        `${errorText(reason)}), so "${request.value}" was not checked and nothing is planned`,
    );
  }
  if (choices === null) {
    throw new Error(
      'The record sizes this system accepts could not be read (pool.dataset.recordsize_choices answered with ' +
        `something that is not a list), so "${request.value}" was not checked and nothing is planned`,
    );
  }
  if (!choices.includes(request.value)) {
    throw new Error(
      `"${request.value}" is not a record size this system accepts for dataset "${request.dataset}"; it accepts ` +
        `${choices.length === 0 ? 'none it listed' : choices.join(', ')}`,
    );
  }
}

const SNAPDIR_EXPOSURE =
  "`.zfs/snapshot` under the dataset's mountpoint, and so through any SMB or NFS share of it, holds every " +
  "snapshot's copy of the data — files deleted since the snapshot was taken, and files as they were before a " +
  'later `chmod` or ACL change, since a snapshot keeps the permissions a file had when it was taken. That is ' +
  'ZFS behaviour, not stated by this API surface.';

function propertyEffect(request: PropertyRequest, current: PropertyReading): string {
  const { property, value } = request;
  let effect = '';
  const unchanged = readingMatches(value, current) === true;
  if (unchanged) {
    effect +=
      value === 'INHERIT'
        ? ' It already inherits, so this changes nothing and is not an error.'
        : ' It is already set to that on this dataset, so this changes nothing and is not an error.';
  }
  if (property === 'recordsize' && current.source !== null && NOT_LOCAL_SOURCES.has(current.source.toUpperCase())) {
    effect +=
      ` NOTHING IN THIS CATALOG CAN PUT BACK ITS SOURCE ${current.source}: INHERIT is refused for \`recordsize\`, ` +
      'and setting the old size again sets it on this dataset.';
  }
  if (NEW_WRITES_ONLY.has(property)) {
    effect +=
      ` EXISTING DATA IS NOT REWRITTEN: only blocks written after the change use the new \`${property}\`, and ` +
      'what is already on the dataset keeps the one it was written with.';
  }
  // A warning beside "this changes nothing" would read as a contradiction.
  if (unchanged) return effect;
  if (property === 'readonly' && value === 'ON') {
    effect +=
      ' WRITES TO THE DATASET WILL FAIL once this is applied — every application, share and client writing to ' +
      'it gets an error — until `readonly` is set back.';
  } else if (property === 'readonly' && value === 'INHERIT') {
    effect +=
      ' If the parent is read-only, WRITES TO THE DATASET WILL FAIL once this is applied; the parent\'s ' +
      'value is not read here.';
  }
  if (property === 'snapdir' && value === 'VISIBLE') {
    effect += ` SNAPSHOT CONTENTS BECOME BROWSABLE once this is applied: ${SNAPDIR_EXPOSURE}`;
  } else if (property === 'snapdir' && value === 'HIDDEN') {
    effect += ` SNAPSHOT CONTENTS STAY REACHABLE BY PATH while HIDDEN — \`.zfs\` is not listed, but opening it by name works: ${SNAPDIR_EXPOSURE}`;
  } else if (property === 'snapdir' && value === 'INHERIT') {
    effect +=
      " If the parent's `snapdir` is VISIBLE or HIDDEN, SNAPSHOT CONTENTS BECOME REACHABLE once this is applied; " +
      `the parent's value is not read here. ${SNAPDIR_EXPOSURE}`;
  }
  return effect;
}

/** The card's caution, on the same cases as {@link propertyEffect}'s warnings. */
function propertyCaution(request: PropertyRequest, current: PropertyReading): string | undefined {
  const { dataset, property, value } = request;
  if (readingMatches(value, current) === true) return undefined;
  const deleted = 'including deleted files';
  if (property === 'snapdir' && value === 'VISIBLE') {
    return `Anyone who can open a share of ${dataset} can read every snapshot, ${deleted}`;
  }
  if (property === 'snapdir' && value === 'HIDDEN') {
    return `Every snapshot stays readable by path through any share of ${dataset}, ${deleted}`;
  }
  if (property === 'snapdir' && value === 'INHERIT') {
    return (
      "If the parent's snapdir is visible or hidden, every snapshot becomes readable through any share of " +
      `${dataset}, ${deleted}`
    );
  }
  if (property === 'readonly' && value === 'ON') return `Every write to ${dataset} will fail until this is set back`;
  if (property === 'readonly' && value === 'INHERIT') {
    return `If the parent is read-only, every write to ${dataset} will fail until this is set back`;
  }
  if (property === 'exec' && value === 'OFF') {
    return `Programs on ${dataset} will no longer run, which stops apps that run from it`;
  }
  if (property === 'recordsize' && current.source !== null && NOT_LOCAL_SOURCES.has(current.source.toUpperCase())) {
    return `No tool here can make ${dataset} inherit its record size again`;
  }
  return undefined;
}

const SOURCE_WORDS: Record<string, string> = {
  LOCAL: 'set on this dataset',
  INHERITED: 'inherited',
  DEFAULT: 'the default',
};

function currentText(current: PropertyReading): string {
  if (current.value === null) return 'current value could not be read';
  const source = current.source?.toUpperCase() ?? null;
  if (source === null) return `now ${current.value}`;
  const words = Object.hasOwn(SOURCE_WORDS, source) ? SOURCE_WORDS[source] : current.source?.toLowerCase();
  return `now ${current.value}, ${words}`;
}

const DATASET_SET_PROPERTY_GUIDANCE =
  '`dataset` and `property` are as named, and `requested` is the value passed, `INHERIT` included. ' +
  '`previous_value` and `previous_source` are the property as a read made immediately before the call ' +
  'reported it; `resulting_value` and `resulting_source` are as the response the update itself answered ' +
  'with states it — never copied from the request. A value is passed through as the system spelled it, ' +
  'including one this catalog does not list, and null is a value that could not be read, NEVER "unset". ' +
  'A source is where ZFS says the value comes from — `LOCAL` set on this dataset, `INHERITED` from an ' +
  'ancestor, `DEFAULT` from ZFS itself — as the system spelled it; those names are ZFS\'s, not declared ' +
  'by this API surface (unconfirmed). `lookup` is what the read before the call did: `FOUND`, `NOT_FOUND` ' +
  '(it listed no such dataset) or `UNREADABLE`, with the reason in `lookup_error`; the call is made ' +
  'whichever it was. `changed` compares the value and source before with the value and source after, ' +
  'and is null where any of the four could not be read. `confirmed` is whether the response shows the ' +
  'state asked for — the value, compared ignoring letter case, with source `LOCAL`; or for INHERIT, a ' +
  'source of `INHERITED` or `DEFAULT`. FALSE IS NOT A SUCCESS: the call did not reject and the property ' +
  'is not in the state asked for. Null is a response that settles it neither way — a value or source ' +
  'that could not be read, or a source other than those three.';

export const datasetSetProperty: MutatingTool = {
  name: 'dataset_set_property',
  description:
    'Sets one ZFS property on one dataset to a value, or back to inheriting it, on this TrueNAS system. ' +
    "READ THE CURRENT VALUE AND SOURCE FIRST with `storage_list_datasets`' `properties` argument, rather " +
    'than proposing a change to learn it. Two-phase: called without a confirmation_token it returns a plan for user approval; called with one ' +
    "it sends the change. `dataset` is the dataset's full name, as `storage_list_datasets` reports it in " +
    '`id`; a name the system does not list fails the plan, naming it. ' +
    SYSTEM_OWNED_SENTENCE +
    '`property` is one of `compression`, ' +
    '`atime`, `recordsize`, `snapdir`, `exec` and `readonly` — properties whose change loses no data, and ' +
    'is undone by setting it back. `snapdir` CAN EXPOSE DATA: VISIBLE lists `.zfs/snapshot` and HIDDEN ' +
    'leaves it reachable by name, so anything but DISABLED makes snapshot contents readable — ' +
    SNAPDIR_EXPOSURE +
    ' Its plan says so. DELIBERATELY NOT SETTABLE HERE: `sync` (DISABLED ' +
    'acknowledges writes before they are on stable storage, so a power loss loses data a client was told ' +
    'was written), `deduplication` (its memory cost, and data written while it was on stays deduplicated ' +
    'after it is turned off), `checksum` (OFF disables ZFS\'s integrity check), `copies` (it affects new ' +
    'writes only), and `acltype` and `aclmode` (they change how every permission on the dataset is ' +
    'interpreted). Quotas are `dataset_set_quota`; reservations and user properties are set by no tool ' +
    'here. `value` is one of the values the API declares for that property, or `INHERIT`, which clears ' +
    "this dataset's own setting so the value comes from its nearest ancestor that sets one, or from ZFS's " +
    'default; anything else fails the plan, naming the accepted values. `recordsize` takes a size from ' +
    "the system's own record size choices, checked when the plan is made, and IS OVERRIDE-ONLY: the API " +
    'declares it a plain string and does not state that it accepts INHERIT, so INHERIT is refused for it. ' +
    '`atime`, `recordsize`, `snapdir` and `exec` are filesystem properties, and a volume fails the plan ' +
    'for them. THE PLAN STATES THE CURRENT VALUE AND SOURCE AND THE VALUE REQUESTED, so wherever the ' +
    'current value could be read the call that undoes this is in the plan — a value whose source was ' +
    'INHERITED or DEFAULT is put back by INHERIT, not by setting that value, which would set it locally — ' +
    'EXCEPT FOR `recordsize`, where INHERIT is refused, so a record size that was inherited or default ' +
    'CANNOT BE PUT BACK TO INHERITING BY ANY TOOL HERE, and its plan says so. ' +
    '`compression` and `recordsize` DO NOT REWRITE EXISTING DATA: only blocks written afterwards use the ' +
    'new setting. `readonly` ON MAKES EVERY WRITE TO THE DATASET FAIL until it is set back. The current ' +
    'value is read when the plan is made and again immediately before the call, for the result; the ' +
    'call is made whatever that second read finds. Setting a value the dataset already holds locally, or ' +
    'INHERIT on one that already inherits, is not an error. `destructiveness` is `reversible`: nothing is ' +
    'deleted, and setting the property back undoes the setting, `recordsize`\'s source aside — but blocks written while a ' +
    '`compression` or `recordsize` was in force keep it, and nothing here rewrites them.',
  resultGuidance: DATASET_SET_PROPERTY_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      dataset: {
        type: 'string',
        description: 'The dataset\'s full name, e.g. "tank/media", as `storage_list_datasets` reports it in `id`.',
      },
      property: {
        type: 'string',
        enum: [...SETTABLE_PROPERTIES],
        description: 'The one ZFS property to set.',
      },
      value: {
        type: 'string',
        description:
          'The new value as the API spells it — e.g. LZ4, ZSTD or OFF for `compression`; ON or OFF for ' +
          '`atime`, `exec` and `readonly`; DISABLED, VISIBLE or HIDDEN for `snapdir`; a size such as 128K ' +
          'for `recordsize` — or INHERIT, which every property here but `recordsize` accepts.',
      },
    },
    required: ['dataset', 'property', 'value'],
  },
  requiredRole: Role.Full,
  mutating: true,
  destructiveness: 'reversible',
  normalizeArgs(rawArgs) {
    const { dataset, property, value } = parsePropertyRequest(rawArgs);
    return { dataset, property, value };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const request = parsePropertyRequest(rawArgs);
    const { dataset, property, value } = request;
    const row = await readPlannedDataset(ctx, dataset, [property]);
    // ZFS refuses filesystem properties on a volume, so the plan does; an
    // unreadable type refuses nothing.
    const type = textOrNull(row['type']);
    let typeNote = '';
    if (FILESYSTEM_ONLY.has(property)) {
      if (type === 'VOLUME') {
        throw new Error(
          `Dataset "${dataset}" is a volume, and \`${property}\` is a filesystem property that ZFS does not ` +
            'set on one',
        );
      }
      if (type === null) {
        typeNote =
          ` Whether this dataset is a filesystem could not be read; ZFS does not set \`${property}\` on a ` +
          'volume, so the call may be rejected.';
      }
    }
    if (property === 'recordsize') await checkRecordsize(ctx, row, request);
    const current = propertyReading(row, property);
    const target =
      value === 'INHERIT'
        ? "INHERIT: clear this dataset's own setting, so the value comes from its nearest ancestor that sets " +
          "one, or from ZFS's default, which this plan does not read"
        : value;
    return [
      {
        method: 'pool.dataset.query',
        params: [[['id', '=', dataset]], datasetReadOptions([property])],
        description:
          `Read dataset "${dataset}"'s \`${property}\`, to report its value and source as they were ` +
          'immediately before the change. Changes nothing.',
        summary: `Check ${dataset}'s current ${property} right before it runs`,
        kind: 'check',
      },
      {
        method: 'pool.dataset.update',
        params: propertyUpdateParams(request),
        description:
          `Set \`${property}\` on dataset "${dataset}". Now: ${readingText(current)}. Will be: ${target}.` +
          `${typeNote}${propertyEffect(request, current)} The current value was read when this plan was made.`,
        summary:
          `Set ${property} on ${dataset} ${value === 'INHERIT' ? 'back to inheriting' : `to ${value}`} ` +
          `(${currentText(current)})`,
        ...optionalCaution(propertyCaution(request, current)),
        kind: 'change',
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const request = parsePropertyRequest(rawArgs);
    const { dataset, property, value } = request;
    // Caught, and nothing branches on it: it only describes the outcome.
    let before: Record<string, unknown> | null = null;
    let lookupError: string | null = null;
    try {
      before = await datasetRow(ctx, dataset, [property]);
    } catch (reason) {
      lookupError = errorText(reason);
    }
    const updated: unknown = await firstValueFrom(
      ctx.system.client.api.call('pool.dataset.update', propertyUpdateParams(request)),
    );
    const previous = propertyReading(before, property);
    // Read off the updated dataset the call answers with, never the request.
    const resulting = propertyReading(recordOrNull(updated), property);
    const readings = [previous.value, previous.source, resulting.value, resulting.source];
    return {
      dataset,
      property,
      requested: value,
      lookup: lookupError !== null ? 'UNREADABLE' : before === null ? 'NOT_FOUND' : 'FOUND',
      lookup_error: lookupError,
      previous_value: previous.value,
      previous_source: previous.source,
      resulting_value: resulting.value,
      resulting_source: resulting.source,
      changed: readings.includes(null)
        ? null
        : previous.value !== resulting.value || previous.source !== resulting.source,
      confirmed: readingMatches(value, resulting),
    };
  },
};

/*
 * `dataset_set_permissions`, and the same change at the end of `dataset_create`:
 * one `filesystem.setperm` on the dataset's own mountpoint, never recursive,
 * watched as a job and read back with `filesystem.stat`.
 */

const SETPERM_WATCH_MS = 30_000;
const SETPERM_WATCH_SECONDS = SETPERM_WATCH_MS / 1000;

/** This family's success vocabulary for the setperm job, passed to `watchJob`. */
const SETPERM_SUCCESS_STATES: ReadonlySet<string> = new Set(['SUCCESS']);

/**
 * Three octal digits, a leading `0` allowed. The middleware's `UnixPerm` takes
 * 000 to 777 only (read from its source, unconfirmed), so setuid, setgid and
 * the sticky bit are refused here rather than sent.
 */
const MODE_PATTERN = /^0?[0-7]{3}$/;

/** The owner arguments passed; one not passed is null and is not sent. `mode` is three digits. */
interface OwnerRequest {
  user: string | null;
  group: string | null;
  mode: string | null;
}

function ownerName(args: Record<string, unknown>, key: 'user' | 'group'): string | null {
  const value = args[key];
  if (value === undefined) return null;
  if (typeof value !== 'string' || value === '') {
    throw new Error(`"${key}" must be the name of a ${key === 'user' ? 'user account' : 'group'} on the system`);
  }
  return value;
}

function parseOwnerRequest(args: Record<string, unknown>): OwnerRequest {
  refuseArgs(args, ['uid', 'gid'], 'the owner is named by `user` and `group`, so an approver reads names');
  const mode = args['mode'];
  if (mode !== undefined && (typeof mode !== 'string' || !MODE_PATTERN.test(mode))) {
    throw new Error(
      '"mode" must be three octal digits, such as "750"; setuid, setgid and the sticky bit are not set by this tool',
    );
  }
  return { user: ownerName(args, 'user'), group: ownerName(args, 'group'), mode: mode === undefined ? null : mode.slice(-3) };
}

function ownerRequested(owner: OwnerRequest): boolean {
  return owner.user !== null || owner.group !== null || owner.mode !== null;
}

/** The owner arguments as passed, normalized, for `requested` and the token. */
function ownerArgs(owner: OwnerRequest): Record<string, string> {
  return Object.fromEntries(Object.entries(owner).filter((entry): entry is [string, string] => entry[1] !== null));
}

/** One builder, so a plan step names exactly the call `execute` makes. The flags are sent as their safe values. */
function setpermParams(path: string, owner: OwnerRequest, stripAcl: boolean): JobParams<ApiSurface, 'filesystem.setperm'> {
  return [{ path, ...ownerArgs(owner), options: { recursive: false, traverse: false, stripacl: stripAcl } }];
}

/** What the setperm sends, in words, for a plan. */
function ownerChangeText(owner: OwnerRequest): string {
  const parts = [
    ...(owner.user === null ? [] : [`user "${owner.user}"`]),
    ...(owner.group === null ? [] : [`group "${owner.group}"`]),
    ...(owner.mode === null ? [] : [`mode ${owner.mode}`]),
  ];
  return listText(parts);
}

/** An ownership reading in words; an unread one says why. */
function ownershipText(section: OwnershipSection): string {
  if (section.unavailable !== null) return `in a state that could not be read (${section.unavailable})`;
  return (
    `owned by ${principalText('user', section.user, 'uid', section.uid)} and ` +
    `${principalText('group', section.group, 'gid', section.gid)}, with mode ` +
    `${section.mode_octal ?? 'that could not be read'}`
  );
}

/** `user "bob" (uid 1000)`; a number with no name says so, and an unread number is stated. */
function principalText(noun: string, name: string | null, idKind: string, id: number | null): string {
  if (id === null) return `a ${noun} that could not be read`;
  return `${noun} ${name === null ? 'with no name reported' : `"${name}"`} (${idKind} ${id})`;
}

/** What a setperm sent, keyed as `filesystem.stat` reads it back. */
function sentOwnership(owner: OwnerRequest): Record<string, string> {
  return {
    ...(owner.user === null ? {} : { user: owner.user }),
    ...(owner.group === null ? {} : { group: owner.group }),
    ...(owner.mode === null ? {} : { mode_octal: `0${owner.mode}` }),
  };
}

interface SetpermOutcome extends WatchedJob {
  watched_seconds: number;
  resulting: OwnershipSection;
  confirmed: boolean | null;
}

/**
 * Starts the setperm job, watches it, then reads the path back. The read is a
 * section of its own, so it never fails a change that has landed; a call that
 * fails before a job is named throws.
 */
async function applyOwnership(
  system: SystemHandle,
  path: string,
  owner: OwnerRequest,
  stripAcl: boolean,
): Promise<SetpermOutcome> {
  const api = system.client.api;
  const job = await watchJob(api, api.callAndGetJobId('filesystem.setperm', setpermParams(path, owner, stripAcl)), {
    watchMs: SETPERM_WATCH_MS,
    successStates: SETPERM_SUCCESS_STATES,
  });
  const resulting = await ownershipOf(system, path);
  return {
    watched_seconds: SETPERM_WATCH_SECONDS,
    ...job,
    resulting,
    confirmed: agreement(sentOwnership(owner), {
      user: resulting.user,
      group: resulting.group,
      mode_octal: resulting.mode_octal,
    }),
  };
}

function setpermWatchSentence(): string {
  return (
    "This starts a background job, which is then followed through the client's own tracking for at most " +
    `${SETPERM_WATCH_SECONDS} seconds; it continues after that whether or not it has finished. ONLY THE ` +
    'MOUNTPOINT DIRECTORY ITSELF CHANGES: nothing is recursive, so the files in it and every dataset beneath ' +
    'it keep their owner and mode. A user or group the system does not know is rejected by the call.'
  );
}

const SETPERM_RESULT_GUIDANCE =
  '`job_id`, `ended`, `succeeded`, `job_state`, `error` and `finished_at` are the `filesystem.setperm` job, ' +
  'watched for at most `watched_seconds`. `ended` false establishes nothing — the job may still be running — ' +
  'and `succeeded` is null wherever `ended` is false. ' +
  WATCH_ERROR_GUIDANCE +
  ' `resulting` is the mountpoint read with `filesystem.stat` when the watch ended, in `dataset_permissions`\' ' +
  'ownership fields with their meanings and its own `unavailable`; beside `ended` false it is a reading taken ' +
  'part-way through. `confirmed` is whether every one of `user`, `group` and `mode` that was sent reads back ' +
  'as sent there, the mode as `mode_octal`: FALSE IS NOT A SUCCESS, and null is a reading that could not be ' +
  'compared. The ACL is not read back; `dataset_permissions` reports whether one remains.';

interface PermissionsRequest {
  dataset: string;
  owner: OwnerRequest;
  stripAcl: boolean;
}

function parsePermissionsRequest(args: Record<string, unknown>): PermissionsRequest {
  refuseArgs(args, ['recursive', 'traverse'], 'it changes the mountpoint directory alone, never what is beneath it');
  const dataset = args['dataset'];
  if (typeof dataset !== 'string' || dataset === '') {
    throw new Error('"dataset" is required and must be a dataset name, such as "tank/apps/postgres"');
  }
  refuseSystemOwned(dataset, 'its permissions are managed by TrueNAS, so this tool does not change them');
  const owner = parseOwnerRequest(args);
  if (!ownerRequested(owner)) {
    throw new Error('Nothing to change: pass at least one of user, group, mode');
  }
  const strip = args['strip_acl'];
  if (strip !== undefined && typeof strip !== 'boolean') throw new Error('"strip_acl" must be a boolean');
  if (strip === true && owner.mode === null) {
    throw new Error('"strip_acl" is accepted only beside a "mode": stripping the ACL leaves the mode as the whole of the permissions');
  }
  return { dataset, owner, stripAcl: strip === true };
}

function permissionsArgs(request: PermissionsRequest): Record<string, string | boolean> {
  return { dataset: request.dataset, ...ownerArgs(request.owner), ...(request.stripAcl ? { strip_acl: true } : {}) };
}

/** The dataset's mountpoint and its ownership, as found where `execute` will send the change. */
interface PermissionsTarget {
  path: string;
  ownership: OwnershipSection;
}

/**
 * Reads the dataset and its mountpoint, refusing a dataset that is gone, a
 * volume, not mounted at a path, or whose path is not its mount: setting the
 * directory beneath an unmounted dataset would change the wrong thing. Made by
 * the plan and again by `execute`, before anything is sent.
 */
async function readPermissionsTarget(ctx: ToolContext, dataset: string): Promise<PermissionsTarget> {
  let row: Record<string, unknown> | null;
  try {
    row = await datasetRow(ctx, dataset, []);
  } catch (reason) {
    throw new Error(`Dataset "${dataset}" could not be read (pool.dataset.query failed: ${errorText(reason)}), so nothing is changed`);
  }
  if (row === null) {
    throw new Error(
      `Dataset "${dataset}" does not exist on this system — \`storage_list_datasets\` reports each dataset's \`id\``,
    );
  }
  if (textOrNull(row['type']) === 'VOLUME') {
    throw new Error(`Dataset "${dataset}" is a volume, which has no mountpoint to own`);
  }
  const mountpoint = textOrNull(row['mountpoint']);
  if (mountpoint === null || !mountpoint.startsWith('/')) {
    throw new Error(`Dataset "${dataset}" is not mounted at a path, so there is no directory to change`);
  }
  const ownership = await ownershipOf(ctx.system, mountpoint);
  if (ownership.unavailable !== null) {
    throw new Error(`"${mountpoint}" could not be read (${ownership.unavailable}), so nothing is changed`);
  }
  if (ownership.is_mountpoint !== true) {
    throw new Error(
      `"${mountpoint}" ${ownership.is_mountpoint === false ? 'is not' : 'could not be read as'} the mount point of ` +
        `dataset "${dataset}", so a change there would reach the directory beneath it rather than the dataset; ` +
        'nothing is changed',
    );
  }
  return { path: mountpoint, ownership };
}

/**
 * The plan's sentence about the ACL, and a caution where `strip_acl` may remove
 * one. A mode on a path with an ACL beyond it fails the plan without
 * `strip_acl`, because the middleware refuses it (read from its source).
 */
function aclPlanSentence(
  request: PermissionsRequest,
  path: string,
  acl: AclSection,
  record: AclRecord | null,
): { text: string; caution?: string } {
  const beyond = acl.unavailable === null ? acl.acl_beyond_mode : null;
  const kind = acl.acl_type === null ? 'ACL' : `${acl.acl_type} ACL`;
  if (request.owner.mode !== null && !request.stripAcl && beyond === true) {
    throw new Error(
      `"${path}" carries an ${kind} beyond its mode, and TrueNAS refuses a mode there unless "strip_acl" is set, ` +
        'which removes every entry of the ACL. Pass user or group alone to keep the ACL, or strip_acl true to ' +
        'replace it with the mode',
    );
  }
  const unread = acl.unavailable === null ? 'could not be read' : `could not be read (${acl.unavailable})`;
  if (record !== null) {
    if (beyond === false) {
      return {
        text:
          ' It carries no ACL beyond its mode, so `strip_acl` removes nothing the mode does not already say; ' +
          'the entries it has are still listed in the result.',
      };
    }
    const listed = record.entries.map((entry) => aclEntryText(entry, record.acl_type === 'NFS4')).join('; ');
    return {
      text:
        ` \`stripacl\` is sent as true, removing ${record.entries.length} ` +
        `${record.entries.length === 1 ? 'entry' : 'entries'} ` +
        `of its ${kind}${beyond === null ? ', which may or may not say more than the mode, since that could not be read' : ''}` +
        `${listed === '' ? '' : `: ${listed}`}. They are read again immediately before the call and listed in the ` +
        'result, so a person can put them back in the TrueNAS web UI.',
      caution:
        `strip_acl REMOVES EVERY ENTRY OF ${beyond === null ? 'ANY ACL' : `THE ${kind.toUpperCase()}`} on ` +
        `"${path}", leaving only the mode: an account or group it admits beyond the owner and group loses that ` +
        'access. No tool here puts the ACL back; the result lists each entry removed.',
    };
  }
  if (request.owner.mode === null) return { text: ' The ACL is left as it is.' };
  if (beyond === null) {
    return {
      text:
        ` Whether it carries an ACL beyond its mode ${unread}; TrueNAS refuses a mode on one unless ` +
        '`strip_acl` is set, so the call may be rejected.',
    };
  }
  return { text: ' It carries no ACL beyond its mode, so the mode is the whole of its permissions.' };
}

/** One ACL entry by named field, as the system spelled it; `type` is NFSv4's, `default` POSIX's. */
interface AclEntry {
  tag: string | null;
  id: number | null;
  who: string | null;
  type: string | null;
  default: boolean | null;
  perms: string | null;
  flags: string | null;
}

/** What `strip_acl` removes: the ACL read immediately before the call. */
interface AclRecord {
  acl_type: string | null;
  acl_beyond_mode: boolean | null;
  entries: AclEntry[];
}

/**
 * A perms or flags record as its basic word, or the names set true joined by
 * commas: `''` where the record sets none, which is a reading, and null only
 * where there was no record to read.
 */
function aclBitsText(value: unknown): string | null {
  const bits = recordOrNull(value);
  if (bits === null) return null;
  const basic = textOrNull(bits['BASIC']);
  if (basic !== null) return basic;
  return Object.keys(bits).filter((key) => bits[key] === true).sort().join(',');
}

/** One entry of either arm; the arm decides which of `type` and `default` it carries. */
function aclEntry(raw: Record<string, unknown>, nfs4: boolean): AclEntry {
  return {
    tag: textOrNull(raw['tag']),
    id: numberOrNull(raw['id']),
    who: textOrNull(raw['who']),
    type: nfs4 ? textOrNull(raw['type']) : null,
    default: nfs4 ? null : booleanOrNull(raw['default']),
    perms: aclBitsText(raw['perms']),
    flags: nfs4 ? aclBitsText(raw['flags']) : null,
  };
}

/**
 * The ACL as a record of every entry, throwing where it cannot be read whole:
 * a list one entry short would understate what `strip_acl` removes. A kind
 * other than NFS4 or POSIX1E is read only where it has no entries.
 */
async function aclRecordOf(system: SystemHandle, path: string): Promise<AclRecord> {
  let answer: unknown;
  try {
    answer = await firstValueFrom(system.client.api.call('filesystem.getacl', [path]));
  } catch (reason) {
    throw new Error(`The ACL of "${path}" could not be read (${errorText(reason)}), so what strip_acl removes cannot be recorded`);
  }
  const acl = recordOrNull(answer);
  const raw = acl?.['acl'];
  const entries = Array.isArray(raw) ? raw.map(recordOrNull) : null;
  const kind = textOrNull(acl?.['acltype']);
  if (acl === null || entries === null || entries.includes(null) || (kind !== 'NFS4' && kind !== 'POSIX1E' && entries.length > 0)) {
    throw new Error(`The ACL of "${path}" did not answer as a list of entries this tool reads, so what strip_acl removes cannot be recorded`);
  }
  const trivial = booleanOrNull(acl['trivial']);
  return {
    acl_type: kind,
    acl_beyond_mode: trivial === null ? null : !trivial,
    entries: (entries as Record<string, unknown>[]).map((entry) => aclEntry(entry, kind === 'NFS4')),
  };
}

/** One entry in words, for a plan: `ALLOW group "staff" (gid 1001): MODIFY, flags INHERIT`. */
function aclEntryText(entry: AclEntry, nfs4: boolean): string {
  const principal =
    entry.tag === 'USER' || entry.tag === 'GROUP'
      ? `${principalText(entry.tag.toLowerCase(), entry.who, entry.tag === 'USER' ? 'uid' : 'gid', entry.id)}`
      : (entry.tag ?? 'an entry whose tag could not be read');
  const perms = entry.perms === null ? 'permissions that could not be read' : entry.perms || 'no permissions';
  if (!nfs4) return `${entry.default === true ? 'default ' : ''}${principal}: ${perms}`;
  const flags = entry.flags === null ? ', flags that could not be read' : entry.flags === '' ? '' : `, flags ${entry.flags}`;
  return `${entry.type ?? 'a type that could not be read'} ${principal}: ${perms}${flags}`;
}

/** Matched across the two readings by the fields the result reports; null where either is unread. */
function ownershipChanged(before: OwnershipSection, after: OwnershipSection): boolean | null {
  const keys = ['uid', 'gid', 'mode_octal'] as const;
  if (after.unavailable !== null || keys.some((key) => before[key] === null || after[key] === null)) return null;
  return keys.some((key) => before[key] !== after[key]);
}

const DATASET_SET_PERMISSIONS_GUIDANCE =
  '`dataset` is the dataset named, `requested` exactly what was passed, and `path` the mountpoint the change ' +
  'was sent to, as found immediately before the call. `previously` is that path read then, in ' +
  "`dataset_permissions`' ownership fields. " +
  '`removed_acl` is null where `strip_acl` was not passed. Otherwise it is the ACL read immediately before ' +
  'the call, which `strip_acl` removes: `acl_type` and EVERY entry, each with `tag`, `id`, `who`, `perms` ' +
  'and, on NFS4, `type` and `flags`, or on POSIX1E, `default`, as the system spelled them, with `perms` and ' +
  '`flags` its basic word or the names set joined by commas, `""` where none is set, and null where unread. ' +
  'It is what a person ' +
  'needs to put the ACL back in the TrueNAS web UI; no tool here does. ' +
  SETPERM_RESULT_GUIDANCE +
  ' `changed` is whether the uid, gid or mode differs between `previously` and `resulting`, null where either ' +
  'has one unread.';

export const datasetSetPermissions: MutatingTool = {
  name: 'dataset_set_permissions',
  description:
    "Changes who owns one ZFS dataset's mountpoint and its permission bits — the owner, group and mode " +
    '`dataset_permissions` reports — on this TrueNAS system. Two-phase: called without a confirmation_token it ' +
    'returns a plan for user approval; called with one it starts the change. `dataset` is the full name as ' +
    "`storage_list_datasets` reports it in `id`; a name the system does not list, a volume, and a dataset not " +
    'mounted at its path each fail the plan. ' +
    SYSTEM_OWNED_SENTENCE +
    '`user` and `group` name an account and a group on the system, and `mode` is three octal digits such as ' +
    '"750"; at least one is required, and only those passed are sent. NEVER RECURSIVE: only the mountpoint ' +
    'directory itself changes, not the files in it or any dataset beneath it. TrueNAS refuses a mode on a path ' +
    'carrying an ACL beyond its mode, so the plan fails there unless `strip_acl` is true, which REMOVES EVERY ' +
    'ENTRY OF THAT ACL and leaves the mode alone in force; it is accepted only beside a mode, and THE PLAN ' +
    'AND THE RESULT LIST EVERY ENTRY REMOVED, read again just before the call, which an unreadable ACL ' +
    'refuses. THE PLAN STATES THE CURRENT OWNER, GROUP AND MODE, so the call that undoes it is in the plan. ' +
    'The dataset and its mount are read again immediately before the call, which is refused if it is gone or ' +
    'no longer mounted. The job is watched for a bounded time and the path read back. `destructiveness` is ' +
    '`reversible`: sending the old values back restores them, BUT NO TOOL HERE PUTS BACK AN ACL `strip_acl` ' +
    'REMOVED; a person restores it in the web UI from the entries listed.',
  resultGuidance: DATASET_SET_PERMISSIONS_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      dataset: {
        type: 'string',
        description: 'The dataset\'s full name, e.g. "tank/apps/postgres", as `storage_list_datasets` reports it in `id`.',
      },
      user: { type: 'string', description: 'The account to own the mountpoint, by name.' },
      group: { type: 'string', description: 'The group to own the mountpoint, by name.' },
      mode: {
        type: 'string',
        pattern: MODE_PATTERN.source,
        description: 'The permission bits, three octal digits such as "750".',
      },
      strip_acl: {
        type: 'boolean',
        description: 'Remove the ACL so the mode is the whole of the permissions. Only beside `mode`. Default false.',
      },
    },
    // "At least one of user, group and mode" is enforced by the parse: some
    // hosts refuse a combinator at the root of an input schema.
    required: ['dataset'],
  },
  requiredRole: Role.Full,
  mutating: true,
  destructiveness: 'reversible',
  singleSystem: true,
  normalizeArgs(rawArgs) {
    return permissionsArgs(parsePermissionsRequest(rawArgs));
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const request = parsePermissionsRequest(rawArgs);
    const { dataset, owner, stripAcl } = request;
    const { path, ownership } = await readPermissionsTarget(ctx, dataset);
    const record = stripAcl ? await aclRecordOf(ctx.system, path) : null;
    const section: AclSection =
      record === null
        ? await aclOf(ctx.system, path)
        : { unavailable: null, acl_type: record.acl_type, acl_beyond_mode: record.acl_beyond_mode };
    const acl = aclPlanSentence(request, path, section, record);
    const recordStep: PlanStep[] = stripAcl
      ? [
          {
            method: 'filesystem.getacl',
            params: [path],
            description:
              `Read the ACL of "${path}" immediately before the call, to list in the result every entry ` +
              '`strip_acl` removes. If it cannot be read whole, the call is refused and nothing is sent. ' +
              'Changes nothing.',
            summary: 'Record the ACL strip_acl removes',
            kind: 'check',
          },
        ]
      : [];
    return [
      {
        method: 'pool.dataset.query',
        params: [[['id', '=', dataset]], datasetReadOptions([])],
        description:
          `Read dataset "${dataset}" again immediately before the call, to find its mountpoint. If it is gone, ` +
          'a volume or not mounted at a path, the call is refused and nothing is sent. Changes nothing.',
        summary: `Check ${dataset} is still there`,
        kind: 'check',
      },
      {
        method: 'filesystem.stat',
        params: [path],
        description:
          `Read the owner, group and mode of "${path}" immediately before the call, refusing it if that path is ` +
          'no longer the mount point of the dataset, and again when the watch ends, to report what resulted. ' +
          `It is now ${ownershipText(ownership)}. Changes nothing.`,
        summary: `Check who owns ${dataset} now`,
        kind: 'check',
      },
      ...recordStep,
      {
        method: 'filesystem.setperm',
        params: setpermParams(path, owner, stripAcl),
        description:
          `Set ${ownerChangeText(owner)} on "${path}", the mountpoint of dataset "${dataset}". It is now ` +
          `${ownershipText(ownership)}.${acl.text} ${setpermWatchSentence()}` +
          `${stripAcl ? '' : ' The ACL was read when this plan was made and is not read again.'}`,
        summary: `Set ${ownerChangeText(owner).replace(/"/g, '')} on ${dataset}`,
        ...optionalCaution(acl.caution),
        kind: 'change',
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const request = parsePermissionsRequest(rawArgs);
    const { path, ownership } = await readPermissionsTarget(ctx, request.dataset);
    // Read whole or the call is refused, so nothing is stripped unrecorded.
    const removed = request.stripAcl ? await aclRecordOf(ctx.system, path) : null;
    const outcome = await applyOwnership(ctx.system, path, request.owner, request.stripAcl);
    return {
      dataset: request.dataset,
      requested: permissionsArgs(request),
      path,
      previously: ownership,
      removed_acl: removed === null ? null : { acl_type: removed.acl_type, entries: removed.entries },
      ...outcome,
      changed: ownershipChanged(ownership, outcome.resulting),
    };
  },
};

/** The create's argument, narrowed to the filesystem arm. */
type FilesystemCreate = Exclude<CallParams<ApiSurface, 'pool.dataset.create'>[0], { volsize: number }>;

/**
 * `dataset_set_property`'s lists, typed over the create's unions: a value only
 * the create declares fails to compile; one only the update declares is left
 * to the middleware to refuse.
 */
const CREATE_VALUES: { [P in 'compression' | 'atime']: Record<NonNullable<FilesystemCreate[P]>, true> } = {
  compression: DECLARED_VALUES.compression,
  atime: DECLARED_VALUES.atime,
};

/**
 * MULTIPROTOCOL is refused: no tool here serves an SMB-and-NFS share. What each
 * type does to access is read from the middleware's
 * `plugins/zfs/share_presets.py`, not this surface.
 */
const SHARE_TYPES = ['GENERIC', 'SMB', 'NFS', 'APPS'] as const satisfies readonly NonNullable<
  FilesystemCreate['share_type']
>[];

type ShareType = (typeof SHARE_TYPES)[number];

/** Their presets set `atime` off and drop a requested one, so it is refused beside them. */
const ATIME_PRESET_TYPES: readonly ShareType[] = ['NFS', 'APPS'];

/** Each leaves the new dataset an ACL beyond its mode, inherited or from a template, so a `mode` is refused beside them. */
const TEMPLATE_TYPES: readonly ShareType[] = ['SMB', 'APPS'];

const CREATE_SETTINGS = {
  comments: 'comments',
  compression: 'compression',
  atime: 'atime',
  recordsize: 'recordsize',
  quota: 'quota_bytes',
  refquota: 'refquota_bytes',
} as const satisfies Partial<Record<keyof FilesystemCreate, string>>;

type CreateSetting = keyof typeof CREATE_SETTINGS;

interface CreateRequest {
  name: string;
  parent: string;
  /** Only the settings passed; one not passed is absent and is not sent. */
  settings: Partial<Record<CreateSetting, string | number>>;
  shareType: ShareType | null;
  /** Set on the new mountpoint after the create, by a second call. */
  owner: OwnerRequest;
}

function parseCreateRequest(args: Record<string, unknown>): CreateRequest {
  refuseArgs(args, ['type', 'volsize'], 'this tool creates a filesystem dataset only');
  refuseArgs(args, ['strip_acl'], 'a new dataset\'s ACL comes from `share_type`; `dataset_set_permissions` takes it');
  refuseArgs(
    args,
    ['encryption', 'encryption_options', 'inherit_encryption'],
    "encryption is inherited from the parent; a passphrase or key of the caller's own is a secret argument, " +
      'which this catalog does not take',
  );
  refuseArgs(args, ['create_ancestors'], 'the parent must already exist, so nothing is created that was not named');
  const name = args['name'];
  if (typeof name !== 'string' || name === '') {
    throw new Error('"name" is required and must be the new dataset\'s full name, such as "tank/projects/new"');
  }
  checkNewDatasetName(name, 'dataset', 'tank/projects/new');
  const settings: CreateRequest['settings'] = {};
  const comments = args['comments'];
  if (comments !== undefined) {
    if (typeof comments !== 'string') throw new Error('"comments" must be text');
    settings.comments = comments;
  }
  for (const property of ['compression', 'atime'] as const) {
    const value = args[property];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !Object.hasOwn(CREATE_VALUES[property], value)) {
      throw new Error(
        `"${String(value)}" is not a value of \`${property}\`; it accepts ${Object.keys(CREATE_VALUES[property]).join(', ')}`,
      );
    }
    settings[property] = value;
  }
  const recordsize = args['recordsize'];
  if (recordsize !== undefined) {
    if (typeof recordsize !== 'string' || recordsize === '') {
      throw new Error('"recordsize" must be a size from the system\'s own record size choices, such as "128K"');
    }
    settings.recordsize = recordsize;
  }
  for (const kind of ['quota', 'refquota'] as const) {
    const key = CREATE_SETTINGS[kind];
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new Error(`"${key}" must be a whole number of bytes, 0 or more`);
    }
    refuseUnderLimitFloor(key, kind, value, 'a new dataset');
    settings[kind] = value;
  }
  const shareType = args['share_type'];
  if (shareType !== undefined && !(SHARE_TYPES as readonly unknown[]).includes(shareType)) {
    throw new Error(`"share_type" must be one of ${SHARE_TYPES.join(', ')}; MULTIPROTOCOL is not sent by this tool`);
  }
  if (settings.atime !== undefined && ATIME_PRESET_TYPES.includes(shareType as ShareType)) {
    throw new Error(
      `"atime" cannot be set with share_type ${String(shareType)}, which sets it off and drops a requested value`,
    );
  }
  const owner = parseOwnerRequest(args);
  if (owner.mode !== null && TEMPLATE_TYPES.includes(shareType as ShareType)) {
    throw new Error(
      `"mode" cannot be set with share_type ${String(shareType)}, which gives the new dataset an ACL beyond its ` +
        'mode, inherited or from a template, and TrueNAS refuses a mode on such a path. Pass user or group ' +
        'alone, or a share_type of GENERIC',
    );
  }
  return {
    name,
    parent: name.split('/').slice(0, -1).join('/'),
    settings,
    shareType: (shareType as ShareType | undefined) ?? null,
    owner,
  };
}

function createArgs(request: CreateRequest): Record<string, string | number> {
  const args: Record<string, string | number> = { name: request.name };
  for (const setting of Object.keys(request.settings) as CreateSetting[]) {
    args[CREATE_SETTINGS[setting]] = request.settings[setting] as string | number;
  }
  if (request.shareType !== null) args['share_type'] = request.shareType;
  return { ...args, ...ownerArgs(request.owner) };
}

/**
 * One builder, so the plan step names exactly the call `execute` makes. The
 * cast: the values were checked by the parse and the plan, which a spread
 * record cannot carry to the compiler.
 */
function createParams(request: CreateRequest): CallParams<ApiSurface, 'pool.dataset.create'> {
  return [
    {
      name: request.name,
      type: 'FILESYSTEM',
      ...request.settings,
      ...(request.shareType === null ? {} : { share_type: request.shareType }),
    } as FilesystemCreate,
  ];
}

/**
 * `encrypted`, `encryption_root` and `locked` are entry fields; the properties
 * behind them are asked for in case a narrowed read would leave them unfilled,
 * which the surface does not state.
 */
const PARENT_PROPERTIES = ['encryption', 'encryptionroot', 'keystatus'];

function encryptionSentence(parent: string, row: Record<string, unknown>): string {
  const encrypted = booleanOrNull(row['encrypted']);
  if (encrypted === false) {
    return ` It will NOT be encrypted: encryption is inherited from the parent, and "${parent}" is not encrypted.`;
  }
  if (encrypted === null) {
    return (
      ` Whether "${parent}" is encrypted could not be read, so whether the new dataset will be is not stated; ` +
      'it inherits the parent\'s encryption either way.'
    );
  }
  const root = textOrNull(row['encryption_root']);
  let text =
    ` It WILL BE ENCRYPTED, inheriting the encryption of "${parent}" under ` +
    `${root === null ? 'an encryption root that could not be read' : `encryption root "${root}"`}.`;
  const locked = booleanOrNull(row['locked']);
  if (locked === true) {
    text +=
      ` "${parent}" IS LOCKED. Whether a dataset can be created under a locked encryption root is ` +
      '(unconfirmed), so the call may be rejected.';
  } else if (locked === null) {
    text += ` Whether "${parent}" is locked could not be read.`;
  }
  return text;
}

const NO_ACL_ACCESS =
  "no ACL is applied, so the new dataset's folder keeps ZFS's defaults, understood to be owned by root and " +
  'writable by root alone (unconfirmed): no other account can reach it until its permissions are set, by ' +
  '`user`, `group` and `mode` here or later by `dataset_set_permissions`.';

const APPS_ACCESS =
  'the built-in `apps` user, which apps installed from the TrueNAS catalog are understood to run as ' +
  '(unconfirmed), is given modify rights';

function templateAccess(shareType: ShareType): string {
  return (
    'the NFS4_RESTRICTED ACL template is applied: besides the folder\'s owner, it admits the group ' +
    '`builtin_users` with modify rights and the group `builtin_administrators` with full control. Accounts with ' +
    'SMB access are understood to be in `builtin_users` (unconfirmed); a group made for one person is not ' +
    `admitted.${shareType === 'APPS' ? ` Then ${APPS_ACCESS}.` : ''}`
  );
}

/** Null where the parent is not mounted at a path: the middleware passes no ACL down then. */
async function parentAcl(system: SystemHandle, parentRow: Record<string, unknown>): Promise<AclSection | null> {
  const mountpoint = textOrNull(parentRow['mountpoint']);
  if (mountpoint === null || !mountpoint.startsWith('/')) return null;
  return aclOf(system, mountpoint);
}

/**
 * Who will reach the new dataset, decided as the middleware decides it.
 * GENERIC applies no ACL. Any other type takes the inherited
 * entries of a parent carrying an NFSv4 ACL beyond its mode; failing that, SMB
 * and APPS apply the NFS4_RESTRICTED template and NFS applies nothing. APPS
 * then adds the `apps` user unless an inherited entry already grants it.
 */
function accessSentence(shareType: ShareType | null, parent: string, acl: AclSection | null): string {
  if (shareType === null || shareType === 'GENERIC') {
    return ` Who can reach it: GENERIC does not take the parent's ACL, and ${NO_ACL_ACCESS}`;
  }
  const fallback = shareType === 'NFS' ? NO_ACL_ACCESS : templateAccess(shareType);
  const inherited =
    `the new dataset takes the entries "${parent}"'s ACL passes down, so whoever "${parent}" admits through ` +
    `an inherited entry can reach it${shareType === 'APPS' ? `, and ${APPS_ACCESS} unless one already grants them` : ''}.`;
  if (acl === null) {
    return ` Who can reach it: "${parent}" is not mounted at a path, so it passes no ACL down, and ${fallback}`;
  }
  if (acl.unavailable !== null || acl.acl_type === null || acl.acl_beyond_mode === null) {
    return (
      ` WHO CAN REACH IT IS NOT KNOWN: whether "${parent}" carries an ACL to pass down could not be read` +
      `${acl.unavailable === null ? '' : ` (${acl.unavailable})`}. If it carries an NFSv4 ACL, ${inherited} ` +
      `If not, ${fallback}`
    );
  }
  if (acl.acl_type === 'NFS4' && acl.acl_beyond_mode) return ` Who can reach it: ${inherited}`;
  return ` Who can reach it: "${parent}" carries no NFSv4 ACL beyond its mode to pass down, so ${fallback}`;
}

function shareTypeSentence(shareType: ShareType | null): string {
  return shareType === null
    ? ' No `share_type` is sent, so the system uses its default, GENERIC.'
    : ` \`share_type\` ${shareType} is sent.`;
}

const SHARE_TYPE_PURPOSE: Record<ShareType, string> = {
  GENERIC: '',
  SMB: ', set up for SMB sharing',
  NFS: ', set up for NFS sharing',
  APPS: ', set up for apps',
};

function settingsSentence(settings: CreateRequest['settings']): string {
  const parts = (Object.keys(settings) as CreateSetting[]).map((setting) => {
    const value = settings[setting];
    if (setting === 'quota' || setting === 'refquota') {
      return `\`${setting}\` ${value === 0 ? 'no limit (sent as 0)' : bytesText(value as number)}`;
    }
    return setting === 'comments' ? `\`comments\` ${JSON.stringify(value)}` : `\`${setting}\` ${String(value)}`;
  });
  if (parts.length === 0) {
    return " No property is set, so every property is inherited from the parent or is ZFS's default.";
  }
  return ` Set on it: ${parts.join('; ')}. Every other property is inherited from the parent or is ZFS's default.`;
}

/**
 * A mode beside NFS: refused where the parent passes an NFSv4 ACL down, since
 * the middleware refuses a mode on the result, and stated where that is unread.
 * SMB and APPS refuse a mode in the parse.
 */
function createModeSentence(request: CreateRequest, parent: string, acl: AclSection | null): string {
  if (request.owner.mode === null || request.shareType !== 'NFS' || acl === null) return '';
  if (acl.unavailable !== null || acl.acl_type === null || acl.acl_beyond_mode === null) {
    return (
      ` Whether "${parent}" passes an NFSv4 ACL down could not be read; if it does, TrueNAS refuses the mode ` +
      'on the new dataset and the second call fails.'
    );
  }
  if (acl.acl_type === 'NFS4' && acl.acl_beyond_mode) {
    throw new Error(
      `"mode" cannot be set here: "${parent}" passes its NFSv4 ACL down to the new dataset, and TrueNAS refuses ` +
        'a mode on a path with an ACL beyond its mode. Pass user or group alone',
    );
  }
  return '';
}

/** Where the create's answer names the path, the plan cannot: it is named, not guessed. */
const CREATED_MOUNTPOINT = '<the mountpoint the create answers with>';

/** The second and third steps, where `user`, `group` or `mode` was passed. */
function createOwnerSteps(request: CreateRequest, modeSentence: string): PlanStep[] {
  const what = ownerChangeText(request.owner);
  return [
    {
      method: 'filesystem.setperm',
      params: setpermParams(CREATED_MOUNTPOINT, request.owner, false),
      description:
        `Then set ${what} on the new dataset's mountpoint, the path the create answers with; where it answers ` +
        `with none, this is not sent. \`stripacl\` is sent as false.${modeSentence} ${setpermWatchSentence()} ` +
        'THIS IS THE SECOND CALL AND NOTHING IS ROLLED BACK: if it fails, the dataset stays as created and the ' +
        'result says so.',
      summary: `Set ${what.replace(/"/g, '')} on it`,
      kind: 'change',
    },
    {
      method: 'filesystem.stat',
      params: [CREATED_MOUNTPOINT],
      description:
        "Read the owner, group and mode of the new dataset's mountpoint when the watch ends, to report what " +
        'resulted. Changes nothing.',
      summary: 'Check who owns it',
      kind: 'check',
    },
  ];
}

/** The setperm after the create. Every failure is data: the dataset exists by then. */
async function ownershipAfterCreate(
  system: SystemHandle,
  created: Record<string, unknown> | null,
  owner: OwnerRequest,
): Promise<{ permissions: Record<string, unknown>; complete: boolean }> {
  const mountpoint = created === null ? null : textOrNull(created['mountpoint']);
  if (mountpoint === null || !mountpoint.startsWith('/')) {
    return ownershipNotSent(null, 'the create answered with no mountpoint that is a path, so nothing was sent');
  }
  try {
    const outcome = await applyOwnership(system, mountpoint, owner, false);
    return {
      permissions: { path: mountpoint, setperm_error: null, ...outcome },
      complete: outcome.ended && outcome.succeeded === true,
    };
  } catch (reason) {
    return ownershipNotSent(mountpoint, errorText(reason));
  }
}

function ownershipNotSent(path: string | null, reason: string): { permissions: Record<string, unknown>; complete: boolean } {
  return {
    permissions: {
      path,
      setperm_error: reason,
      watched_seconds: SETPERM_WATCH_SECONDS,
      job_id: null,
      ended: false,
      succeeded: null,
      job_state: null,
      error: null,
      finished_at: null,
      watch_error: null,
      resulting: unreadOwnership('the permissions were not set'),
      confirmed: null,
    },
    complete: false,
  };
}

/**
 * The created dataset in `storage_list_datasets`' six fields, never the entry
 * forwarded (it carries every property and `user_properties`). Absent is null.
 */
function createdDataset(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row['id'] ?? null,
    pool: row['pool'] ?? null,
    type: row['type'] ?? null,
    mountpoint: row['mountpoint'] ?? null,
    used: (row['used'] as ZfsProperty | undefined)?.parsed ?? null,
    available: (row['available'] as ZfsProperty | undefined)?.parsed ?? null,
  };
}

const DATASET_CREATE_GUIDANCE =
  '`name` is the dataset named, and `requested` is exactly what was passed, under the arguments\' own ' +
  'names. `created` is the dataset as the response the create itself answered with states it — never ' +
  'copied from the request — through the fields `storage_list_datasets` reports: `id`, `pool`, `type`, ' +
  '`mountpoint`, `used` and `available`, each as the system sent it and null where the response carried ' +
  'none. `created` is null where the response was not a dataset at all, which is NOT evidence that ' +
  'nothing was created: `storage_list_datasets` is how to check. `permissions` is null where no `user`, ' +
  '`group` or `mode` was passed. Otherwise it is the second call: `path` is the mountpoint the create ' +
  'answered with, null where it named none, and `setperm_error` is why the change was not sent or was ' +
  'rejected, null where its job started — THE DATASET EXISTS EITHER WAY. ' +
  SETPERM_RESULT_GUIDANCE +
  ' `complete` is true where nothing more was asked or that job ended in success, and false otherwise, ' +
  'including a job still running when the watch ended.';

export const datasetCreate: MutatingTool = {
  name: 'dataset_create',
  description:
    'Creates one ZFS filesystem dataset under an existing parent on this TrueNAS system. Two-phase: called ' +
    'without a confirmation_token it returns a plan for user approval; called with one it sends the create. ' +
    '`name` is the new dataset\'s full name: the parent\'s `id` as `storage_list_datasets` reports it, a ' +
    'slash, and the new name. THE PARENT MUST EXIST: one the system does not list fails the plan, and no ' +
    'intermediate dataset is created. A name that exists fails the plan. The new name may hold only letters, ' +
    'digits, `_`, `-`, `.`, `:` and space; `ix-applications` and `.system` are reserved. ONLY FILESYSTEMS, ' +
    'no zvols. ENCRYPTION IS INHERITED FROM THE PARENT — no encryption setting, passphrase or key is taken — ' +
    'and THE PLAN STATES WHETHER THE NEW DATASET WILL BE ENCRYPTED, and under which root. Optional: ' +
    '`comments`; `compression` and `atime`, values the API declares; `recordsize`, from the system\'s own ' +
    'choices; `quota_bytes` and `refquota_bytes`, `0` being no limit; `share_type`, one of GENERIC, SMB, NFS ' +
    'and APPS (MULTIPROTOCOL is refused); and `user`, `group` and `mode`, set on the new mountpoint after the ' +
    'create as `dataset_set_permissions` sets them, where a failure leaves the dataset made and is reported. ' +
    'WHO CAN REACH IT DEPENDS ON `share_type` AND THE PARENT. GENERIC, the default, applies no ACL and does ' +
    'not take the parent\'s, so the folder is understood to be owned by root and writable by root alone ' +
    '(unconfirmed) unless `user`, `group` or `mode` change that. SMB, NFS and APPS take the entries the ' +
    'parent\'s ACL passes down when the parent carries an NFSv4 ACL beyond its mode. Otherwise SMB and APPS ' +
    'apply the NFS4_RESTRICTED template, admitting the owner, the group `builtin_users` with modify rights and ' +
    '`builtin_administrators` with full control; SMB users are understood to be in `builtin_users` ' +
    '(unconfirmed), and a group made for one person is not admitted. NFS then applies no ACL. APPS also gives ' +
    'the built-in `apps` user modify rights (unconfirmed). SMB and APPS refuse a `mode`, as does NFS under a ' +
    'parent passing an ACL down: TrueNAS will not set a mode under such an ACL. CHOOSE APPS FOR A FOLDER AN ' +
    'INSTALLED APP MUST READ OR WRITE, even one also shared over SMB; SMB for one only shared over SMB. NFS ' +
    'and APPS set `atime` off, so `atime` is refused beside them. THE PLAN STATES WHO WILL BE ABLE TO REACH ' +
    'THE DATASET, reading the parent\'s ACL for every `share_type` but GENERIC (read from the TrueNAS ' +
    'implementation). Every setting not passed is inherited or ZFS\'s default. `destructiveness` is ' +
    '`reversible`: nothing is deleted. BUT NO TOOL IN THIS CATALOG DELETES A DATASET.',
  resultGuidance: DATASET_CREATE_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description: 'The new dataset\'s full name, e.g. "tank/projects/new"; its parent must already exist.',
      },
      comments: { type: 'string', description: 'A comment stored on the dataset.' },
      compression: {
        type: 'string',
        description:
          'The compression algorithm, as the API spells it, e.g. LZ4, ZSTD or OFF; any other value fails the ' +
          'plan, naming the accepted ones.',
      },
      atime: {
        type: 'string',
        enum: Object.keys(CREATE_VALUES.atime),
        description: 'Whether reads update access times.',
      },
      recordsize: {
        type: 'string',
        description: "A record size from the system's own record size choices, e.g. 128K or 1M.",
      },
      quota_bytes: {
        type: 'integer',
        minimum: 0,
        description:
          'A `quota` in bytes: caps the dataset with its descendants and snapshots. 0 is no limit; any other ' +
          'value must be at least 1073741824 (1 GiB), which TrueNAS requires.',
      },
      refquota_bytes: {
        type: 'integer',
        minimum: 0,
        description:
          'A `refquota` in bytes: caps the data the dataset itself holds. 0 is no limit; any other value must ' +
          'be at least 1073741824 (1 GiB), which TrueNAS requires.',
      },
      share_type: {
        type: 'string',
        enum: [...SHARE_TYPES],
        description:
          'What the dataset is prepared for, which decides who can reach it. Omitted, the system\'s default, ' +
          'GENERIC, is used. APPS for a folder an installed app uses, SMB for one only shared over SMB.',
      },
      user: { type: 'string', description: 'The account to own the new mountpoint, by name.' },
      group: { type: 'string', description: 'The group to own the new mountpoint, by name.' },
      mode: {
        type: 'string',
        pattern: MODE_PATTERN.source,
        description: 'The new mountpoint\'s permission bits, three octal digits such as "750".',
      },
    },
    required: ['name'],
  },
  requiredRole: Role.Full,
  mutating: true,
  destructiveness: 'reversible',
  normalizeArgs(rawArgs) {
    return createArgs(parseCreateRequest(rawArgs));
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const request = parseCreateRequest(rawArgs);
    const { name, parent } = request;
    let parentRow: Record<string, unknown> | null;
    try {
      parentRow = await datasetRow(ctx, parent, PARENT_PROPERTIES);
    } catch (reason) {
      throw new Error(
        `Parent dataset "${parent}" could not be read (pool.dataset.query failed: ${errorText(reason)}), so ` +
          'nothing is planned',
      );
    }
    if (parentRow === null) {
      throw new Error(
        `Parent dataset "${parent}" does not exist on this system, and this tool does not create it — ` +
          "`storage_list_datasets` reports each dataset's `id`",
      );
    }
    // ZFS refuses a dataset under a volume, so the plan does; an unreadable
    // type refuses nothing and is stated.
    const parentType = textOrNull(parentRow['type']);
    if (parentType === 'VOLUME') {
      throw new Error(`Parent dataset "${parent}" is a volume, and ZFS does not create a dataset under one`);
    }
    const typeNote =
      parentType === null
        ? ` Whether "${parent}" is a filesystem could not be read; ZFS does not create a dataset under a volume, ` +
          'so the call may be rejected.'
        : '';
    let existing: Record<string, unknown> | null;
    try {
      existing = await datasetRow(ctx, name, []);
    } catch (reason) {
      throw new Error(
        `Whether dataset "${name}" already exists could not be read (pool.dataset.query failed: ` +
          `${errorText(reason)}), so nothing is planned`,
      );
    }
    if (existing !== null) {
      throw new Error(`Dataset "${name}" already exists on this system`);
    }
    const recordsize = request.settings.recordsize;
    if (typeof recordsize === 'string') await checkRecordsize(ctx, parentRow, { dataset: name, value: recordsize });
    const sendsPreset = request.shareType !== null && request.shareType !== 'GENERIC';
    const acl = sendsPreset ? await parentAcl(ctx.system, parentRow) : null;
    const modeSentence = createModeSentence(request, parent, acl);
    return [
      {
        method: 'pool.dataset.create',
        params: createParams(request),
        description:
          `Create filesystem dataset "${name}" under "${parent}".${typeNote}` +
          `${encryptionSentence(parent, parentRow)}${shareTypeSentence(request.shareType)}` +
          `${accessSentence(request.shareType, parent, acl)}${settingsSentence(request.settings)} The parent` +
          `${sendsPreset ? ', its ACL' : ''} and the name were read when this plan was made and are not read again.`,
        summary: `Create dataset ${name}${SHARE_TYPE_PURPOSE[request.shareType ?? 'GENERIC']}`,
        kind: 'change',
      },
      ...(ownerRequested(request.owner) ? createOwnerSteps(request, modeSentence) : []),
    ];
  },
  async execute(ctx, rawArgs) {
    const request = parseCreateRequest(rawArgs);
    const created: unknown = await firstValueFrom(
      ctx.system.client.api.call('pool.dataset.create', createParams(request)),
    );
    // Read off the new dataset the call answers with, never the request.
    const held = recordOrNull(created);
    const outcome = {
      name: request.name,
      requested: createArgs(request),
      created: held === null ? null : createdDataset(held),
    };
    if (!ownerRequested(request.owner)) return { ...outcome, permissions: null, complete: true };
    return { ...outcome, ...(await ownershipAfterCreate(ctx.system, held, request.owner)) };
  },
};

/** The most descendants `dataset_rename`'s plan names; the full count is always stated. */
const RENAME_DESCENDANTS_LIMIT = 50;

interface RenameRequest {
  dataset: string;
  newName: string;
  newParent: string;
}

function parseRenameRequest(args: Record<string, unknown>): RenameRequest {
  refuseArgs(
    args,
    ['recursive'],
    'what it means on a dataset rename is not established (ZFS applies `rename -r` to snapshots), so it is not sent',
  );
  refuseArgs(
    args,
    ['force'],
    'it is always sent as true, the acknowledgement TrueNAS requires before a rename, and does not unmount a busy ' +
      'dataset (unconfirmed)',
  );
  const dataset = args['dataset'];
  if (typeof dataset !== 'string' || dataset === '') {
    throw new Error('"dataset" is required and must be the dataset\'s full name, such as "tank/projects"');
  }
  const segments = dataset.split('/');
  if (segments.includes('')) {
    throw new Error(`"${dataset}" is not a dataset name: write its full name with no empty part, such as "tank/projects"`);
  }
  if (segments.length === 1) {
    throw new Error(
      `"${dataset}" is a pool's root dataset, whose name is the pool's own; this tool does not rename a pool`,
    );
  }
  const newName = args['new_name'];
  if (typeof newName !== 'string' || newName === '') {
    throw new Error('"new_name" is required and must be the dataset\'s new full name, such as "tank/archive"');
  }
  checkNewDatasetName(newName, 'dataset', 'tank/archive');
  const newSegments = newName.split('/');
  if (newSegments[0] !== segments[0]) {
    throw new Error(
      `"${newName}" is in pool "${newSegments[0]}" and "${dataset}" is in pool "${segments[0]}"; a rename stays ` +
        'in its pool, and moving a dataset to another pool is a replication, which this tool does not do',
    );
  }
  if (newName === dataset) throw new Error(`"${newName}" is already the dataset's name`);
  if (newName.startsWith(`${dataset}/`)) {
    throw new Error(`"${newName}" is beneath "${dataset}" itself, and ZFS does not move a dataset beneath itself`);
  }
  return { dataset, newName, newParent: newSegments.slice(0, -1).join('/') };
}

/**
 * What `force: true` means, for the plan and the guidance. 28.0 refusing a
 * rename without it was seen on the appliance (#135); the rest is read from the
 * middleware source of 25.10 and 28.0.
 */
const RENAME_FORCE_ACCOUNT =
  '`force` is sent as true. TrueNAS 28.0 refuses a rename without it (seen on a live system). Read from the ' +
  '25.10 and 28.0 source (unconfirmed): both refuse a rename without it, and it only acknowledges that the ' +
  'middleware makes no safety check of its own; it does not force an unmount, so a busy dataset is still ' +
  'rejected by the system. What 27.0 does with it was not read (unconfirmed).';

function renameParams(request: RenameRequest): CallParams<ApiSurface, 'pool.dataset.rename'> {
  return [request.dataset, { new_name: request.newName, force: true }];
}

/**
 * The read after the rename names both datasets, so no walk. The filter is
 * written twice (a `const` would widen out of the filter tuple); a test holds
 * the plan step and the read in step.
 */
const BOTH_NAMES_OPTIONS = { extra: { retrieve_children: false, properties: [] } };

function bothNamesParams(request: RenameRequest): unknown {
  return [[['id', 'in', [request.dataset, request.newName]]], BOTH_NAMES_OPTIONS];
}

/** Which of the two names the system lists, matched by id on the response. */
async function readBothNames(
  ctx: ToolContext,
  request: RenameRequest,
): Promise<{ oldListed: boolean; newListed: boolean }> {
  const rows = await firstValueFrom(
    ctx.system.client.api.query(
      'pool.dataset.query',
      [['id', 'in', [request.dataset, request.newName]]],
      BOTH_NAMES_OPTIONS,
    ),
  );
  const ids = rows.map((row) => textOrNull(recordOrNull(row)?.['id']));
  return { oldListed: ids.includes(request.dataset), newListed: ids.includes(request.newName) };
}

/**
 * Refuses a dataset that is, holds or sits inside the system dataset
 * (`systemdataset.config`'s `basename`). An unreadable configuration refuses
 * too: a check that defaults to "safe" is the costly direction.
 */
async function refuseSystemDataset(ctx: ToolContext, dataset: string): Promise<void> {
  let basename: string | null;
  try {
    const config = recordOrNull(await firstValueFrom(ctx.system.client.api.call('systemdataset.config')));
    basename = config === null ? null : textOrNull(config['basename']);
  } catch (reason) {
    throw new Error(
      `Whether "${dataset}" is or holds the system dataset could not be read (systemdataset.config failed: ` +
        `${errorText(reason)}), so nothing is planned`,
    );
  }
  if (basename === null) {
    throw new Error(
      `Whether "${dataset}" is or holds the system dataset could not be read (systemdataset.config named no ` +
        'dataset), so nothing is planned',
    );
  }
  if (basename === dataset || basename.startsWith(`${dataset}/`) || dataset.startsWith(`${basename}/`)) {
    throw new Error(
      `"${dataset}" ${basename === dataset ? 'is' : basename.startsWith(`${dataset}/`) ? 'holds' : 'is inside'} ` +
        `the system dataset "${basename}", where middleware keeps its own state, so this tool does not rename it ` +
        '— `system_dataset_config` reports which pool holds it',
    );
  }
}

async function descendantsSentence(ctx: ToolContext, request: RenameRequest): Promise<string> {
  const { dataset, newName } = request;
  let rows: unknown[];
  try {
    // A listing of every dataset needs the walk; the prefix is matched on the response.
    rows = await firstValueFrom(
      ctx.system.client.api.query('pool.dataset.query', [], { extra: { retrieve_children: true, properties: [] } }),
    );
  } catch (reason) {
    return (
      ` Its descendants could not be read (pool.dataset.query failed: ${errorText(reason)}), so which datasets ` +
      'move with it is not stated here; every one of them does.'
    );
  }
  // A row whose id cannot be read is counted, not dropped: it may be a
  // descendant, and dropping it moves the sentence towards "moves alone".
  const ids = rows.map((row) => textOrNull(recordOrNull(row)?.['id']));
  const unreadable = ids.filter((id) => id === null).length;
  const unreadSentence =
    unreadable === 0
      ? ''
      : ` ${plural(unreadable, 'listed dataset')} could not be read by name, and any of them may move with it too.`;
  const descendants = ids
    .filter((id): id is string => id !== null && id.startsWith(`${dataset}/`))
    .sort((left, right) => left.localeCompare(right));
  if (descendants.length === 0) {
    return unreadable === 0
      ? ' No descendant of it was listed, so it moves alone.'
      : ` No descendant of it was listed by name.${unreadSentence}`;
  }
  const named = descendants
    .slice(0, RENAME_DESCENDANTS_LIMIT)
    .map((id) => `"${id}" becomes "${newName}${id.slice(dataset.length)}"`);
  const rest = descendants.length - named.length;
  return (
    ` ${plural(descendants.length, 'descendant')} ${descendants.length === 1 ? 'moves' : 'move'} with it: ` +
    `${named.join('; ')}${rest > 0 ? `; and ${rest} more, not named here (the first ${RENAME_DESCENDANTS_LIMIT} are)` : ''}.` +
    unreadSentence
  );
}

/**
 * What `pool.dataset.attachments` reports refers to the dataset. Names are
 * all-or-nothing and an unreadable entry is counted, since a shorter list says
 * fewer things refer to it. A failed read is stated, never silent.
 */
async function attachmentsSentence(ctx: ToolContext, dataset: string): Promise<string> {
  const unknownFate =
    ' WHAT HAPPENS TO EACH OF THESE ON RENAME IS NOT ESTABLISHED HERE: this tool does not update them, and does ' +
    'not state that the system will.';
  let answer: unknown;
  try {
    answer = await firstValueFrom(ctx.system.client.api.call('pool.dataset.attachments', [dataset]));
  } catch (reason) {
    return (
      ` WHAT REFERS TO "${dataset}" COULD NOT BE ESTABLISHED (pool.dataset.attachments failed: ` +
      `${errorText(reason)}); shares, tasks, apps and VMs may refer to it by name or path.`
    );
  }
  if (!Array.isArray(answer)) {
    return (
      ` WHAT REFERS TO "${dataset}" COULD NOT BE ESTABLISHED (pool.dataset.attachments did not answer with a ` +
      'list); shares, tasks, apps and VMs may refer to it by name or path.'
    );
  }
  if (answer.length === 0) {
    return (
      ` The system reports nothing referring to "${dataset}" (pool.dataset.attachments listed none); whether ` +
      'that read covers everything that can refer to a dataset is not stated by the API (unconfirmed).'
    );
  }
  let unreadable = 0;
  const parts: string[] = [];
  for (const entry of answer) {
    const held = recordOrNull(entry);
    if (held === null) {
      unreadable += 1;
      continue;
    }
    const type = textOrNull(held['type']);
    const service = textOrNull(held['service']);
    const names = strictTextList(held['attachments']);
    parts.push(
      `${type === null ? 'an entry of a type that could not be read' : type}` +
        `${service === null ? '' : ` (service ${service})`}: ` +
        `${names === null ? 'names that could not be read' : names.length === 0 ? 'no name listed' : names.map((name) => `"${name}"`).join(', ')}`,
    );
  }
  if (unreadable > 0) parts.push(`${plural(unreadable, 'entry')} that could not be read`);
  return ` The system reports these referring to "${dataset}": ${parts.join('; ')}.${unknownFate}`;
}

const DATASET_RENAME_GUIDANCE =
  '`dataset` and `new_name` are the names passed. `renamed` is read off `pool.dataset.query` made after the ' +
  'call, NEVER from the call returning, since the call answers with nothing: true is the old name no longer ' +
  'listed and the new one listed; false is that read completing and showing anything else, which ' +
  '`old_name_listed` and `new_name_listed` spell out; null is that read failing, with `read_error` naming ' +
  'why. NULL IS NOT "NOT RENAMED" — the call had already been accepted, and `storage_list_datasets` is how ' +
  'to check. `lookup` is `READ` or `UNREADABLE`, and both listed fields are null under the second. ' +
  RENAME_FORCE_ACCOUNT;

export const datasetRename: MutatingTool = {
  name: 'dataset_rename',
  description:
    'Renames one ZFS dataset within its pool on this TrueNAS system, after a plan naming what refers to it. ' +
    'Two-phase: called without a confirmation_token it returns a plan for user approval; called with one it ' +
    'sends the rename. `dataset` is the full name as `storage_list_datasets` reports it in `id`, and ' +
    '`new_name` the full new name; the new name may sit under a different parent, which must already exist ' +
    'in the same pool. THE PLAN FAILS, NAMING THE REASON, for a dataset the system does not list, a pool\'s ' +
    'root dataset, the system dataset or a dataset that holds it or sits inside it (as `systemdataset.config` ' +
    'names it — a configuration that could not be read refuses too), a new name in another pool, a new name ' +
    'that already exists or that sits beneath the dataset itself, a new parent that does not exist or is a ' +
    'volume, a new last part that is `.` or `..` or holds a character other than letters, digits, `_`, `-`, ' +
    '`.`, `:` and space, and `ix-applications` and `.system`. Name length is not checked here, and ZFS ' +
    'rejects a name that is too long. EVERY DESCENDANT MOVES WITH IT: ' +
    `"tank/a/b" becomes "tank/new/b". The plan names them, the first ${RENAME_DESCENDANTS_LIMIT} by name and ` +
    'the rest by count. THE PLAN LISTS WHAT `pool.dataset.attachments` REPORTS REFERS TO THE DATASET — ' +
    'shares, tasks, apps, VMs, whatever the system reports — by type and name. THIS TOOL DOES NOT UPDATE ' +
    'THOSE REFERENCES AND DOES NOT CLAIM THE SYSTEM WILL: what happens to each kind on rename is ' +
    '(unconfirmed), and a reference left pointing at the old name or path breaks. Where that read fails the ' +
    'plan says what refers to the dataset could not be established; it does not say "nothing". `recursive` ' +
    'is not taken. `force` is sent as true, as TrueNAS requires; it does not unmount, so A BUSY DATASET IS ' +
    'REJECTED BY THE SYSTEM (unconfirmed). Everything is read when the plan is made and not ' +
    "again. `destructiveness` is `reversible`: renaming back restores the name, BUT NOT WHAT BROKE IN " +
    'BETWEEN — a share, task, app or VM that failed while its reference pointed at a name that did not ' +
    'exist.',
  resultGuidance: DATASET_RENAME_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      dataset: {
        type: 'string',
        description: 'The dataset\'s full name, e.g. "tank/projects", as `storage_list_datasets` reports it in `id`.',
      },
      new_name: {
        type: 'string',
        description: 'The new full name in the same pool, e.g. "tank/archive"; its parent must already exist.',
      },
    },
    required: ['dataset', 'new_name'],
  },
  requiredRole: Role.Full,
  mutating: true,
  destructiveness: 'reversible',
  // Disruptive: breaks whatever refers to the dataset by its old name.
  singleSystem: true,
  normalizeArgs(rawArgs) {
    const { dataset, newName } = parseRenameRequest(rawArgs);
    return { dataset, new_name: newName };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const request = parseRenameRequest(rawArgs);
    const { dataset, newName, newParent } = request;
    await readPlannedDataset(ctx, dataset, []);
    await refuseSystemDataset(ctx, dataset);
    let existing: Record<string, unknown> | null;
    try {
      existing = await datasetRow(ctx, newName, []);
    } catch (reason) {
      throw new Error(
        `Whether dataset "${newName}" already exists could not be read (pool.dataset.query failed: ` +
          `${errorText(reason)}), so nothing is planned`,
      );
    }
    if (existing !== null) throw new Error(`Dataset "${newName}" already exists on this system`);
    // ZFS renames under an existing parent only; this tool creates none.
    let parentRow: Record<string, unknown> | null;
    try {
      parentRow = await datasetRow(ctx, newParent, []);
    } catch (reason) {
      throw new Error(
        `New parent dataset "${newParent}" could not be read (pool.dataset.query failed: ${errorText(reason)}), ` +
          'so nothing is planned',
      );
    }
    if (parentRow === null) {
      throw new Error(`New parent dataset "${newParent}" does not exist on this system, and this tool does not create it`);
    }
    if (textOrNull(parentRow['type']) === 'VOLUME') {
      throw new Error(`New parent dataset "${newParent}" is a volume, and ZFS does not hold a dataset under one`);
    }
    const descendants = await descendantsSentence(ctx, request);
    const attachments = await attachmentsSentence(ctx, dataset);
    return [
      {
        method: 'pool.dataset.rename',
        params: renameParams(request),
        description:
          `Rename dataset "${dataset}" to "${newName}".${descendants}${attachments} ${RENAME_FORCE_ACCOUNT} ` +
          'Everything above was read when this plan was made and is not read again.',
      },
      {
        method: 'pool.dataset.query',
        params: bothNamesParams(request),
        description:
          `After the rename, read whether "${dataset}" and "${newName}" are listed, to report whether the ` +
          'rename took effect. Changes nothing.',
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const request = parseRenameRequest(rawArgs);
    const { dataset, newName } = request;
    try {
      await firstValueFrom(ctx.system.client.api.call('pool.dataset.rename', renameParams(request)));
    } catch (reason) {
      throw new Error(`Renaming dataset "${dataset}" to "${newName}" failed: ${errorText(reason)}`, { cause: reason });
    }
    // The call answers `null`, so the outcome is read. The rename has landed by
    // here, so this read may not fail the tool.
    let reading: { oldListed: boolean; newListed: boolean } | null = null;
    let readError: string | null = null;
    try {
      reading = await readBothNames(ctx, request);
    } catch (reason) {
      readError = errorText(reason);
    }
    return {
      dataset,
      new_name: newName,
      lookup: reading === null ? 'UNREADABLE' : 'READ',
      read_error: readError,
      old_name_listed: reading?.oldListed ?? null,
      new_name_listed: reading?.newListed ?? null,
      renamed: reading === null ? null : !reading.oldListed && reading.newListed,
    };
  },
};
