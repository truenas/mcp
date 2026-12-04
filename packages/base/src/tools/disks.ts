import { firstValueFrom } from 'rxjs';
import { Role } from '@/interfaces';
import { MutatingTool, PlanStep, ReadOnlyTool, SystemHandle, ToolContext } from '@/catalog/tool';
import {
  booleanOrNull,
  effectiveLimit,
  errorText,
  numberOrNull,
  recordOrNull,
  textOrNull,
  unreportedKeys,
  notAList,
} from '@/tools/common';

/**
 * Hardware inventory: the physical disks under the pools.
 *
 * A `disk.query` row carries the SED passphrase (`passwd`) and its KMIP key id,
 * so the allowlist below is a credential boundary. Serial numbers are
 * identifying but not secret.
 */

/** What the enclosure read found for one disk; `disks_list`'s guidance says what each means. */
type BayLookup = 'FOUND' | 'NOT_FOUND' | 'MULTIPLE' | 'UNREADABLE';

interface Bay {
  identify_light: string | null;
  bay_lookup: BayLookup;
  bay_read_error: string | null;
}

/** The slots the enclosures list, or why they could not be read. Never fails the listing. */
async function readBays(ctx: ToolContext): Promise<ListedSlots | string> {
  try {
    return listSlots(await readEnclosures(ctx));
  } catch (reason) {
    return errorText(reason);
  }
}

function unreadEntries(unread: number): string {
  return `${unread} enclosure entr${unread === 1 ? 'y' : 'ies'} could not be read in full`;
}

function bayOf(disk: unknown, bays: ListedSlots | string): Bay {
  if (typeof bays === 'string') return { identify_light: null, bay_lookup: 'UNREADABLE', bay_read_error: bays };
  const name = textOrNull(disk);
  if (name === null) {
    return { identify_light: null, bay_lookup: 'UNREADABLE', bay_read_error: 'the disk has no name to find its slot by' };
  }
  const found = bays.slots.filter(({ element }) => textOrNull(element['dev']) === name);
  const [slot] = found;
  if (found.length > 1) return { identify_light: null, bay_lookup: 'MULTIPLE', bay_read_error: null };
  if (slot !== undefined) {
    return { identify_light: textOrNull(slot.element['drive_bay_light_status']), bay_lookup: 'FOUND', bay_read_error: null };
  }
  if (bays.unread > 0) {
    return { identify_light: null, bay_lookup: 'UNREADABLE', bay_read_error: unreadEntries(bays.unread) };
  }
  return { identify_light: null, bay_lookup: 'NOT_FOUND', bay_read_error: null };
}

const DISKS_LIST_GUIDANCE =
  '`identify_light` is the `drive_bay_light_status` of the enclosure slot whose ' +
  'device is the disk: `ON` or `OFF`, the kernel\'s `locate` setting for the ' +
  'slot rather than an observation of the LED, or null. A NULL LIGHT IS NEVER A ' +
  'LIGHT THAT IS OFF; `bay_lookup` says why it is null. `FOUND`: a slot lists ' +
  'the disk, and a null light is a slot that reported no state. `NOT_FOUND`: ' +
  'every enclosure entry was read and none lists the disk — a system or disk ' +
  'without a managed enclosure, with no light `disk_identify` can reach. ' +
  '`MULTIPLE`: more than one slot lists the disk, so no one light is reported. ' +
  '`UNREADABLE`: the enclosures could not be read, or not in full, so the disk ' +
  'may sit in a slot that was not read; `bay_read_error` says why, and is null ' +
  'for every other lookup.';

export const disksList: ReadOnlyTool = {
  name: 'disks_list',
  description:
    'Physical disks attached to a TrueNAS system: device name, model, serial ' +
    'number, size in bytes, media type (HDD/SSD) and transfer mode, plus which ' +
    'ZFS pool each disk belongs to. `pool` is null when the disk belongs to no ' +
    'pool; the field is absent entirely when the system did not report pool ' +
    'membership, which is not the same as the disk being unassigned. Each disk ' +
    'also carries `identify_light`, the locate (identify) light of the ' +
    'enclosure bay it sits in, as `enclosure2.query` reports it, with ' +
    '`bay_lookup` saying whether a managed enclosure slot lists the disk at ' +
    'all; this is how to check later whether `disk_identify` left a light on.',
  resultGuidance: DISKS_LIST_GUIDANCE,
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler(ctx) {
    const [disks, bays] = await Promise.all([
      firstValueFrom(
        // `extra.pools` attaches each disk's pool. `extra` is an open record, so
        // the key is unconfirmed and an absent `pool` is its own state below.
        ctx.system.client.api.query('disk.query', [], { extra: { pools: true } }),
      ),
      readBays(ctx),
    ]);
    return disks.map((disk) => ({
      name: disk['name'],
      model: disk['model'],
      serial: disk['serial'],
      size_bytes: disk['size'],
      type: disk['type'],
      transfermode: disk['transfermode'],
      // Null is "in no pool"; an absent key is "membership not reported".
      ...('pool' in disk ? { pool: disk['pool'] } : {}),
      ...bayOf(disk['name'], bays),
    }));
  },
};

/**
 * Disk temperatures, and optionally how they have moved.
 *
 * Only temperature: the client declares no `smart.*` method, so test results,
 * error counts and power-on hours are unreachable.
 *
 * Unconfirmed, and stated in the description rather than assumed:
 * - `disk.temperatures` is declared `Record<string, unknown>`. The middleware
 *   source (`plugins/disk_/temperature.py`) answers each disk with a
 *   `[temp_c, crit]` pair when thresholds are asked for, a bare number when
 *   not, and null for a disk it could not read. A record is still read, through
 *   `TEMPERATURE_KEYS`, in case another version answers with one.
 * - Whether reading a temperature wakes a spun-down disk. The default of every
 *   disk is kept; the description tells a caller with parked disks to name them.
 *
 * `disk.temperature_alerts` is not read; `alerts_list` already reads alerts.
 */

/**
 * Key names inside one disk's temperature record. A guess: the client does not
 * describe the record. `unreported_fields` makes a wrong guess visible.
 */
const TEMPERATURE_KEYS = {
  temperature: 'temp',
  warning: 'warn',
  critical: 'crit',
} as const;

/** Declared by the client (`DiskTemperatureAggEntry`), so not a guess. */
const AGGREGATE_KEYS = { min: 'min', max: 'max', avg: 'avg' } as const;

/** Used where `history_days` was passed but could not be read. */
const DEFAULT_HISTORY_DAYS = 7;

/** Bounds what the system is asked to scan; the response is three numbers either way. */
const MAX_HISTORY_DAYS = 90;

const NOT_A_RECORD = 'the system answered with something other than a record of temperatures';

const NOT_A_LIST = notAList('disks');

interface DiskTemperature {
  name: string;
  temperature_reported: boolean;
  temperature_celsius: number | null;
  warning_celsius: number | null;
  critical_celsius: number | null;
  unreported_fields: string[] | null;
  recent: {
    min_celsius: number | null;
    max_celsius: number | null;
    avg_celsius: number | null;
  } | null;
}

interface Read {
  record: Record<string, unknown> | null;
  error: string | null;
}

/**
 * The disks the caller asked about, or null for every disk. A malformed entry
 * throws rather than being dropped, which would answer about fewer disks.
 */
function requestedDisks(raw: unknown): string[] | null {
  if (raw == null) return null;
  if (!Array.isArray(raw)) throw new Error('"disks" must be a list of device names');
  return raw.map((entry) => {
    const name = textOrNull(entry);
    if (name === null) throw new Error('"disks" must hold non-empty device names');
    return name;
  });
}

function requestedHistoryDays(raw: unknown): number | null {
  if (raw == null) return null;
  return effectiveLimit(raw, DEFAULT_HISTORY_DAYS, MAX_HISTORY_DAYS);
}

/**
 * Every disk name the system lists. Fatal where it cannot be read, since both
 * later reads need the names; a non-list answer is raised too, never read as
 * "no disks".
 */
async function allDiskNames(system: SystemHandle): Promise<string[]> {
  const rows: unknown = await firstValueFrom(system.client.api.query('disk.query'));
  if (!Array.isArray(rows)) throw new Error(NOT_A_LIST);
  return rows.flatMap((row) => {
    const name = textOrNull(recordOrNull(row)?.['name']);
    return name === null ? [] : [name];
  });
}

async function readRecord(read: () => Promise<unknown>): Promise<Read> {
  try {
    const answer = await read();
    const record = recordOrNull(answer);
    if (record === null) return { record: null, error: NOT_A_RECORD };
    return { record, error: null };
  } catch (reason) {
    return { record: null, error: errorText(reason) };
  }
}

function readRecent(value: unknown): DiskTemperature['recent'] {
  const entry = recordOrNull(value);
  if (entry === null) return null;
  return {
    min_celsius: numberOrNull(entry[AGGREGATE_KEYS.min]),
    max_celsius: numberOrNull(entry[AGGREGATE_KEYS.max]),
    avg_celsius: numberOrNull(entry[AGGREGATE_KEYS.avg]),
  };
}

/**
 * One disk's row. `Object.hasOwn` rather than `in`, which walks the prototype
 * and would report a disk named `constructor` as present.
 */
function readDiskTemperature(
  name: string,
  temperatures: Record<string, unknown>,
  aggregates: Record<string, unknown> | null,
): DiskTemperature {
  const recent = aggregates === null ? null : readRecent(aggregates[name]);
  if (!Object.hasOwn(temperatures, name)) {
    return {
      name,
      temperature_reported: false,
      temperature_celsius: null,
      warning_celsius: null,
      critical_celsius: null,
      unreported_fields: null,
      recent,
    };
  }

  const value = temperatures[name];
  // The `[temp_c, crit]` pair is what the middleware answers with when
  // thresholds are asked for; it carries no warning threshold.
  if (Array.isArray(value) && value.length === 2) {
    return {
      name,
      temperature_reported: true,
      temperature_celsius: numberOrNull(value[0]),
      warning_celsius: null,
      critical_celsius: numberOrNull(value[1]),
      unreported_fields: null,
      recent,
    };
  }

  const record = recordOrNull(value);
  // Anything else that is not a record is read as the temperature itself;
  // `unreported_fields` is null because the entry named no keys.
  if (record === null) {
    return {
      name,
      temperature_reported: true,
      temperature_celsius: numberOrNull(value),
      warning_celsius: null,
      critical_celsius: null,
      unreported_fields: null,
      recent,
    };
  }

  // Built from the keys that produced a value, not from `TEMPERATURE_KEYS`, so
  // a right key with a value of the wrong type is still named as unreported.
  const reported: string[] = [];
  const fromRecord = (key: string): number | null => {
    const read = numberOrNull(record[key]);
    if (read !== null) reported.push(key);
    return read;
  };

  return {
    name,
    temperature_reported: true,
    temperature_celsius: fromRecord(TEMPERATURE_KEYS.temperature),
    warning_celsius: fromRecord(TEMPERATURE_KEYS.warning),
    critical_celsius: fromRecord(TEMPERATURE_KEYS.critical),
    unreported_fields: unreportedKeys(record, reported),
    recent,
  };
}

export const disksTemperature: ReadOnlyTool = {
  name: 'disks_temperature',
  description:
    'How hot each disk in a TrueNAS system is running right now, the ' +
    'thresholds the system judges it against, and — when asked for — how that ' +
    'temperature has moved over recent days. `storage_pool_status` reports a ' +
    'pool as degraded only once a device has already failed and `alerts_list` ' +
    'reports a threshold that has already been crossed; this is what answers ' +
    '"which disk is running hot but has not tripped anything yet". ' +
    'THIS TOOL REPORTS TEMPERATURE AND NOTHING ELSE FROM SMART: no self-test ' +
    'results, no error or reallocation counts, no power-on hours. None of ' +
    'those is reachable through the client this server uses, so their absence ' +
    'is not something a caller can work around by asking differently. ' +
    '`disks` names the devices to report on, using the same names `disks_list` ' +
    'reports; omitted, every disk the system lists is reported. A name that ' +
    'the system does not answer for is still listed, with ' +
    '`temperature_reported` false. A DISK THE LISTING GAVE NO READABLE NAME ' +
    'FOR IS NOT REPORTED AT ALL, because there is no name to ask about or to ' +
    'match an answer back to; `disks_list` is the inventory and is what says ' +
    'how many disks there are. ' +
    'IT IS NOT ESTABLISHED WHETHER READING A TEMPERATURE WAKES A SPUN-DOWN ' +
    'DISK. Nothing in the client says, and this has not been checked against a ' +
    'live system. If it does, calling this with no `disks` argument would spin ' +
    'up every parked drive on the system — so on a system where disks are ' +
    'deliberately kept in standby, NAME THE DISKS YOU WANT rather than asking ' +
    'for all of them. This does not make the tool mutating: it changes no ' +
    'configuration and no data. ' +
    'TEMPERATURES AND THRESHOLDS ARE IN DEGREES CELSIUS. The API declares no ' +
    'unit for them; the unit is carried in the field names because SMART and ' +
    'ATA define a drive temperature in Celsius and nothing else is an ordinary ' +
    'answer for one. ' +
    '`temperature_reported` says whether the system answered for that disk at ' +
    'all, and IS THE FIELD THAT SEPARATES THE THREE WAYS A TEMPERATURE CAN BE ' +
    'MISSING. False means the temperature read did not mention this disk. True ' +
    'with a null `temperature_celsius` means it did mention it and reported no ' +
    'temperature this tool could read — WHICH COVERS AN SSD THAT PUBLISHES NO ' +
    'TEMPERATURE AND A DISK THAT WAS ASLEEP OR UNREADABLE, and those are NOT ' +
    'distinguishable from each other here; do not read either as a cold disk. ' +
    'A read that failed outright is the third: `disks` is then null and ' +
    '`unavailable` says why, rather than every disk reporting null. ' +
    '`warning_celsius` and `critical_celsius` are the thresholds the system ' +
    'reported for that disk, and are null where it reported none this tool ' +
    'could read — a null threshold is not "no threshold is set", it is "none ' +
    'was reported"; `alert_settings` is where the alert policy itself lives. ' +
    'The client declares the response as a record of unknown content. Per the ' +
    'TrueNAS source (unconfirmed on a live system), each disk\'s entry is a ' +
    'pair of the temperature and the critical threshold, which carries no ' +
    'warning threshold, so `warning_celsius` is then null. AN ENTRY THAT IS A ' +
    'RECORD INSTEAD IS READ UNDER GUESSED KEY NAMES, and nothing from it is ' +
    'passed through: `unreported_fields` names — by key only, never by value — ' +
    'every key it carried whose value is not reported above, including a key ' +
    'looked for whose value was not a number. IF ALL THREE FIELDS ARE NULL AND ' +
    '`unreported_fields` IS FULL, the values are under the names listed and ' +
    'this tool did not read them; do not read the nulls as a disk with no ' +
    'temperature. An EMPTY `unreported_fields` means every key the record ' +
    'carried is reported. It is NULL where the entry was not a record: a ' +
    'pair, a bare number, or no entry for this disk. ' +
    '`recent` is the history and is READ ONLY WHEN `history_days` ASKS FOR IT. ' +
    'It comes from the metrics the system records for itself rather than from ' +
    'the device, so it answers how a temperature has moved and never what it ' +
    'is now. `history` is null when no history was asked for, and every ' +
    '`recent` is then null too. Otherwise `history.days` is the window ' +
    'actually used — the request is rounded down and bounded to between 1 and ' +
    '90 days — and `history.unavailable` names the reason where that read ' +
    'failed, in which case every `recent` is null as well. With `history` ' +
    'present and `unavailable` null, a null `recent` is a disk the aggregate ' +
    'held no readable entry for. `min_celsius`, `max_celsius` and ' +
    '`avg_celsius` are each null where the system reported no value for them, ' +
    'and a `recent` whose three fields are all null is an entry that was there ' +
    'and said nothing. ' +
    '`disks` IS NULL WHEN THE TEMPERATURES COULD NOT BE READ and empty when ' +
    'the system lists no disks — never the same answer — and `unavailable` ' +
    'carries the reason for the first. This tool states no verdict: whether a ' +
    'temperature is a problem depends on the drive and the room, and the ' +
    'thresholds reported beside it are the system\'s own judgement rather than ' +
    'this tool\'s. It does not report which disks have already tripped a ' +
    'temperature alert, which is `alerts_list`; does not report disk model, ' +
    'size or pool membership, which is `disks_list`; does not report disk I/O ' +
    'error counters; and changes no threshold, standby policy or anything ' +
    'else.',
  inputSchema: {
    type: 'object',
    properties: {
      disks: {
        type: 'array',
        items: { type: 'string' },
        description:
          'The devices to report on, named as `disks_list` names them — ' +
          '["sda", "sdb"]. Omitted, every disk the system lists. Naming them ' +
          'is the safer call on a system with disks deliberately in standby; ' +
          'see the tool description.',
      },
      history_days: {
        type: 'number',
        description:
          'How many days of recorded history to summarise into `recent`. ' +
          'Omitted, no history is read at all and every `recent` is null. ' +
          'Rounded down, and bounded to between 1 and 90.',
      },
    },
  },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }, args) {
    const requested = requestedDisks(args['disks']);
    const days = requestedHistoryDays(args['history_days']);

    // `disk.temperature_agg` requires names, so "all disks" lists them first.
    const names = requested ?? (await allDiskNames(system));
    // An empty `names` would otherwise be read as every disk.
    if (names.length === 0) {
      return {
        disks: [],
        unavailable: null,
        history: days === null ? null : { days, unavailable: null },
      };
    }

    const [temperatures, aggregates] = await Promise.all([
      readRecord(() =>
        firstValueFrom(system.client.api.call('disk.temperatures', [names, true])),
      ),
      days === null
        ? Promise.resolve<Read>({ record: null, error: null })
        : readRecord(() =>
            firstValueFrom(system.client.api.call('disk.temperature_agg', [names, days])),
          ),
    ]);

    const history = days === null ? null : { days, unavailable: aggregates.error };

    const held = temperatures.record;
    if (held === null) {
      return { disks: null, unavailable: temperatures.error, history };
    }

    return {
      disks: names.map((name) => readDiskTemperature(name, held, aggregates.record)),
      unavailable: null,
      history,
    };
  },
};

/**
 * `disk_identify`: one disk's enclosure locate light.
 *
 * The slot is found by matching the disk's name to a slot's `dev` in
 * `enclosure2.query`, not through `disk.query`'s `enclosure`: in the middleware
 * source nothing writes the column that field is computed from, and no
 * enclosure entry has the `number` it would map to. `set_slot_status` takes the
 * enclosure `id` and the slot key under `elements['Array Device Slot']`.
 *
 * The keys read were confirmed from the middleware source, not a live system.
 * `drive_bay_light_status` is the slot's sysfs `locate` bit, not the LED.
 */

const DISK_SLOT_ELEMENT = 'Array Device Slot';

const DISK_NAMES_FROM = 'names come from `disks_list`';

interface IdentifyArgs {
  disk: string;
  on: boolean;
}

function parseIdentifyArgs(args: Record<string, unknown>): IdentifyArgs {
  const disk = textOrNull(args['disk']);
  if (disk === null) {
    throw new Error('"disk" is required and must be a disk name, as `disks_list` reports it');
  }
  const on = args['on'];
  if (typeof on !== 'boolean') throw new Error('"on" is required and must be a boolean');
  return { disk, on };
}

/** The disk as `disk.query` describes it, for the approver and the person at the rack. */
interface IdentifiedDisk {
  serial: string | null;
  model: string | null;
  /** Null for "in no pool", undefined for "membership not reported". */
  pool: string | null | undefined;
}

/**
 * Reads the disk by name, or fails naming it. Plan-time only, so not a step.
 * The row is matched by `name`, since a dropped filter returns every disk.
 */
async function readIdentifiedDisk(ctx: ToolContext, disk: string): Promise<IdentifiedDisk> {
  const rows: unknown = await firstValueFrom(
    ctx.system.client.api.query('disk.query', [['name', '=', disk]], { extra: { pools: true } }),
  );
  if (!Array.isArray(rows)) throw new Error(NOT_A_LIST);
  const row = rows.map(recordOrNull).find((entry) => textOrNull(entry?.['name']) === disk);
  if (row == null) throw new Error(`No disk named "${disk}" on this system — ${DISK_NAMES_FROM}`);
  return {
    serial: textOrNull(row['serial']),
    model: textOrNull(row['model']),
    pool: 'pool' in row ? textOrNull(row['pool']) : undefined,
  };
}

interface DiskSlot {
  enclosureId: string;
  enclosureLabel: string | null;
  slot: number;
  supportsIdentify: boolean | null;
  /** `drive_bay_light_status`: `ON`, `OFF`, or null where none was reported. */
  light: string | null;
}

function slotElements(enclosure: Record<string, unknown>): [string, Record<string, unknown> | null][] | null {
  const elements = recordOrNull(enclosure['elements']);
  const slots = elements === null ? null : recordOrNull(elements[DISK_SLOT_ELEMENT]);
  if (slots === null) return null;
  return Object.entries(slots).map(([key, value]) => [key, recordOrNull(value)]);
}

function slotNumber(key: string): number | null {
  return /^\d+$/.test(key) ? Number(key) : null;
}

function slotOf(enclosure: Record<string, unknown>, key: string, element: Record<string, unknown>): DiskSlot | string {
  const enclosureId = textOrNull(enclosure['id']);
  const slot = slotNumber(key);
  if (enclosureId === null || slot === null) {
    return enclosureId === null ? 'an enclosure whose id could not be read' : `a slot keyed "${key}"`;
  }
  return {
    enclosureId,
    enclosureLabel: textOrNull(enclosure['label']),
    slot,
    supportsIdentify: booleanOrNull(element['supports_identify_light']),
    light: textOrNull(element['drive_bay_light_status']),
  };
}

/**
 * The enclosure entries, null for one that was not a record. An unreadable
 * entry is kept so it is counted: it could be the one holding the disk.
 */
async function readEnclosures(ctx: ToolContext): Promise<(Record<string, unknown> | null)[]> {
  const rows: unknown = await firstValueFrom(ctx.system.client.api.query('enclosure2.query'));
  if (!Array.isArray(rows)) {
    throw new Error('the system answered `enclosure2.query` with something other than a list of enclosures');
  }
  return rows.map(recordOrNull);
}

interface ListedSlot {
  enclosure: Record<string, unknown>;
  key: string;
  element: Record<string, unknown>;
}

interface ListedSlots {
  slots: ListedSlot[];
  /** Entries not read in full, a slot that was not a record included: any could hold a given disk. */
  unread: number;
}

function listSlots(enclosures: (Record<string, unknown> | null)[]): ListedSlots {
  const slots: ListedSlot[] = [];
  let unread = 0;
  for (const enclosure of enclosures) {
    const elements = enclosure === null ? null : slotElements(enclosure);
    if (enclosure === null || elements === null) {
      unread += 1;
      continue;
    }
    if (elements.some(([, element]) => element === null)) unread += 1;
    for (const [key, element] of elements) {
      if (element !== null) slots.push({ enclosure, key, element });
    }
  }
  return { slots, unread };
}

/**
 * The one slot whose `dev` is the disk, or a refusal. Made again by `execute`,
 * because the token binds the disk's name and not the slot the plan found. A
 * disk listed in two slots is refused: either could be the wrong bay.
 */
async function findDiskSlot(ctx: ToolContext, disk: string): Promise<DiskSlot> {
  const { slots, unread } = listSlots(await readEnclosures(ctx));
  const found = slots
    .filter(({ element }) => textOrNull(element['dev']) === disk)
    .map(({ enclosure, key, element }) => slotOf(enclosure, key, element));
  if (found.length > 1) {
    throw new Error(
      `Disk "${disk}" is listed in ${found.length} enclosure slots on this system, so which bay to light is not ` +
        'established; nothing is sent',
    );
  }
  const [slot] = found;
  if (slot === undefined) {
    throw new Error(
      `The system reports no managed enclosure slot for disk "${disk}"` +
        (unread > 0 ? `, but ${unreadEntries(unread)}, so it may be in one of those. ` : '. ') +
        'A system or disk without a managed enclosure has no locate light this tool can reach',
    );
  }
  if (typeof slot === 'string') {
    throw new Error(`Disk "${disk}" is listed in ${slot}, so the call cannot name its slot; nothing is sent`);
  }
  return slot;
}

/** The middleware refuses a slot that does not support identification, so the plan refuses first. */
function identifyRefusal(disk: string, slot: DiskSlot): string | null {
  if (slot.supportsIdentify !== false) return null;
  return (
    `Slot ${slot.slot} of enclosure "${slot.enclosureId}", which holds disk "${disk}", reports that it does not ` +
    'support an identify light, and the middleware refuses the call for such a slot'
  );
}

function setSlotParams(slot: DiskSlot, on: boolean): [{ enclosure_id: string; slot: number; status: 'ON' | 'OFF' }] {
  return [{ enclosure_id: slot.enclosureId, slot: slot.slot, status: on ? 'ON' : 'OFF' }];
}

function describeSlot(slot: DiskSlot): string {
  const label = slot.enclosureLabel === null ? '' : ` ("${slot.enclosureLabel}")`;
  return `slot ${slot.slot} of enclosure "${slot.enclosureId}"${label}`;
}

function poolSentence(pool: string | null | undefined): string {
  if (pool === undefined) return 'the system did not report its pool membership';
  if (pool === null) return 'it is in no pool';
  return `it is a member of pool "${pool}"`;
}

function lightSentence(slot: DiskSlot, on: boolean): string {
  const target = on ? 'ON' : 'OFF';
  if (slot.light === null) {
    return 'The slot reported no locate state, so whether the light is on now was not read.';
  }
  if (slot.light === target) return `Its locate state already reads ${target}, which is not an error.`;
  return `Its locate state reads ${slot.light} now.`;
}

const IDENTIFY_GUIDANCE =
  '`enclosure_id` and `slot` are what the call was sent, found immediately before ' +
  'it by the slot whose device is `disk`. `requested` is `ON` or `OFF`. ' +
  '`previous_light` is the slot\'s `drive_bay_light_status` read immediately ' +
  'before the call, and `resulting_light` the same field read again immediately ' +
  'after it, finding the slot by enclosure id and slot number. Each is `ON`, ' +
  '`OFF`, or null where the slot reported no state: SOME SLOTS DO NOT REPORT ONE, ' +
  'and then NO STATE WAS READ AND NOTHING HERE SAYS THE LIGHT IS ON. Both are the ' +
  'kernel\'s `locate` setting for the slot, not an observation of the LED: ' +
  '`ON` means the system accepted that the light should be lit, not that anyone ' +
  'saw it. `confirmed` is true where `resulting_light` equals `requested`, false ' +
  'where it reads the other value, and null where no state was read — `confirmed: ' +
  'null` is a request that was accepted and not checked, never a lit light. ' +
  '`resulting_lookup` says what the read after the call did: `FOUND`; `NOT_FOUND`, ' +
  'where no enclosure listed that slot; or `UNREADABLE`, the read failing, with ' +
  '`resulting_read_error` naming why and null otherwise. A read after the call ' +
  'that failed is not a failed call: the call had already been made.';

export const diskIdentify: MutatingTool = {
  name: 'disk_identify',
  description:
    'Turns the locate (identify) light of the enclosure slot one disk sits in on ' +
    'or off, on this TrueNAS system, so the person at the rack pulls the right ' +
    'drive. Two-phase: called without a confirmation_token it returns a plan for ' +
    'user approval; called with one it sends the change. `disk` is the device ' +
    'name as `disks_list` reports it, and `on` is required: true lights the ' +
    'slot, false turns it off. A disk this system does not list fails the plan, ' +
    'naming it. The slot is the one `enclosure2.query` lists the disk\'s device ' +
    'in; A DISK NO ENCLOSURE SLOT LISTS FAILS THE PLAN, saying the system ' +
    'reports no managed enclosure slot for it — that is a system or a disk ' +
    'without a managed enclosure, and not something the caller did wrong. A ' +
    'disk listed in more than one slot fails ' +
    'too, and so does a slot that reports it does not support an identify ' +
    'light, which the middleware refuses. The plan names the disk\'s serial, ' +
    'model and pool membership beside the enclosure and slot, so the approver ' +
    'and the person at the rack agree on which disk it is. Whether the light ' +
    'actually lit can be read back only as far as the slot reports a locate ' +
    'state; the result never reports the light as on from the request alone. ' +
    '`disks_list` reads the same state later, as each disk\'s `identify_light`. ' +
    'The `CLEAR` status and fault lights are not covered, and nothing here ' +
    'lists enclosures or empty slots. `destructiveness` is `reversible`: the ' +
    'reverse call turns the light back, and no data or configuration is ' +
    'touched.',
  resultGuidance: IDENTIFY_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      disk: {
        type: 'string',
        description: 'The disk, as `disks_list` reports it in `name`, e.g. "sdb".',
      },
      on: {
        type: 'boolean',
        description: 'true turns the slot\'s locate light on; false turns it off.',
      },
    },
    required: ['disk', 'on'],
  },
  requiredRole: Role.Full,
  mutating: true,
  destructiveness: 'reversible',
  // A disk name means a different disk on every system.
  singleSystem: true,
  normalizeArgs(rawArgs) {
    const { disk, on } = parseIdentifyArgs(rawArgs);
    return { disk, on };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const args = parseIdentifyArgs(rawArgs);
    const identified = await readIdentifiedDisk(ctx, args.disk);
    const slot = await findDiskSlot(ctx, args.disk);
    const refusal = identifyRefusal(args.disk, slot);
    if (refusal !== null) throw new Error(refusal);
    const support =
      slot.supportsIdentify === null
        ? ' Whether the slot supports an identify light could not be read, so the middleware may refuse the call.'
        : '';
    return [
      {
        method: 'enclosure2.query',
        params: [],
        description:
          `Read the enclosures, to find the slot whose device is "${args.disk}" — ${describeSlot(slot)} when this ` +
          'plan was made. Changes nothing. If no slot lists the disk when this runs, nothing is sent. This same read ' +
          'is made again immediately after the call, to report the locate state that resulted.',
      },
      {
        method: 'enclosure2.set_slot_status',
        params: setSlotParams(slot, args.on),
        description:
          `Turn the locate light of ${describeSlot(slot)} ${args.on ? 'ON' : 'OFF'}. That slot holds disk ` +
          `"${args.disk}", serial ${identified.serial ?? '(not reported)'}, model ` +
          `${identified.model ?? '(not reported)'}; ${poolSentence(identified.pool)}. ` +
          `${lightSentence(slot, args.on)}${support}`,
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const args = parseIdentifyArgs(rawArgs);
    // Not caught: the call's params come from this read, so a failure here is
    // a refusal before anything is sent.
    const slot = await findDiskSlot(ctx, args.disk);
    const refusal = identifyRefusal(args.disk, slot);
    if (refusal !== null) throw new Error(refusal);
    const requested = args.on ? 'ON' : 'OFF';
    await firstValueFrom(ctx.system.client.api.call('enclosure2.set_slot_status', setSlotParams(slot, args.on)));
    // The call has landed by here, so this read may not fail the tool.
    let lookup: 'FOUND' | 'NOT_FOUND' | 'UNREADABLE' = 'NOT_FOUND';
    let readError: string | null = null;
    let resultingLight: string | null = null;
    try {
      const enclosure = (await readEnclosures(ctx)).find((entry) => textOrNull(entry?.['id']) === slot.enclosureId);
      const element = enclosure == null ? undefined : slotElements(enclosure)?.find(
        ([key]) => slotNumber(key) === slot.slot,
      );
      if (element !== undefined) {
        lookup = 'FOUND';
        resultingLight = element[1] === null ? null : textOrNull(element[1]['drive_bay_light_status']);
      }
    } catch (reason) {
      lookup = 'UNREADABLE';
      readError = errorText(reason);
    }
    return {
      disk: args.disk,
      enclosure_id: slot.enclosureId,
      slot: slot.slot,
      requested,
      previous_light: slot.light,
      resulting_light: resultingLight,
      resulting_lookup: lookup,
      resulting_read_error: readError,
      confirmed: resultingLight === null ? null : resultingLight === requested,
    };
  },
};
