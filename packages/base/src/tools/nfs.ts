import { firstValueFrom } from 'rxjs';
import { Role } from '@/interfaces';
import { ReadOnlyTool } from '@/catalog/tool';
import {
  errorText,
  numberOrNull,
  recordOrNull,
  textOrNull,
  unreportedKeys,
  notAList,
} from '@/tools/common';

/**
 * NFS family: who is reaching the system over NFS right now, from the running
 * service rather than configuration.
 *
 * NFSv3 and NFSv4 are two lists because they mean different things by
 * "client": v3 is stateless and reports only `{ ip, export }` mounts, while a
 * v4 client registers and holds open state. Merging them would drop one side's
 * vocabulary or invent the other's.
 */

type Source = 'nfsv3' | 'nfsv4';

/**
 * Reported rather than thrown: a system serving NFSv4 alone can reject the v3
 * call, and that must not lose the v4 answer.
 */
interface Failure {
  source: Source;
  error: string;
}

interface Attempt<T> {
  value: T[] | null;
  failure: Failure | null;
}

const NOT_A_LIST = notAList('clients');

/**
 * The read is a thunk so a synchronous throw is caught too. The directory
 * declares both methods as answering a union that also admits a bare row and a
 * count, so a non-list answer is reported like a rejection rather than letting
 * a `.map` throw and take the other version's answer down with it.
 */
async function readClients<T>(source: Source, read: () => Promise<T[]>): Promise<Attempt<T>> {
  try {
    const rows: unknown = await read();
    if (!Array.isArray(rows)) return { value: null, failure: { source, error: NOT_A_LIST } };
    return { value: rows as T[], failure: null };
  } catch (reason) {
    return { value: null, failure: { source, error: errorText(reason) } };
  }
}

/**
 * One NFSv3 mount: one entry per host and export, not grouped per host. The
 * row is read as `unknown` so a non-object row cannot throw and take the NFSv4
 * answer with it, and an unreadable row stays as nulls: dropping it would
 * shorten the list towards "nobody has this mounted".
 */
interface Nfsv3Client {
  ip: string | null;
  export: string | null;
}

function readNfsv3Client(client: unknown): Nfsv3Client {
  const record = recordOrNull(client) ?? {};
  return { ip: textOrNull(record['ip']), export: textOrNull(record['export']) };
}

/**
 * One registered NFSv4 client. Only `id` has a declared content; everything
 * else is read out of the open `info` and `states` records (see `INFO_KEYS`).
 */
interface Nfsv4Client {
  id: string | null;
  address: string | null;
  status: string | null;
  seconds_from_last_renew: number | null;
  minor_version: number | null;
  state_count: number | null;
  state_types: string[] | null;
  unreported_info_fields: string[] | null;
  unreported_state_fields: string[] | null;
}

/**
 * (unconfirmed) `info` is `Record<string, unknown>`; these are the per-client
 * labels the Linux NFS server publishes, spaces and all, not checked on a live
 * system. A wrong guess shows as nulls beside a full `unreported_info_fields`.
 */
const INFO_KEYS = {
  address: 'address',
  status: 'status',
  renew: 'seconds from last renew',
  minorVersion: 'minor version',
} as const;

const STATE_TYPE_KEY = 'type';

/**
 * `count` includes entries that could not be read: a count of zero claims
 * "holding nothing", so an unreadable entry must not lower it. `types` simply
 * omits a type it could not read.
 */
interface States {
  count: number | null;
  types: string[] | null;
  unreported: string[] | null;
}

function readStates(value: unknown): States {
  if (!Array.isArray(value)) return { count: null, types: null, unreported: null };
  const types = new Set<string>();
  const unreported = new Set<string>();
  for (const entry of value) {
    const record = recordOrNull(entry);
    if (record === null) continue;
    const type = textOrNull(record[STATE_TYPE_KEY]);
    if (type !== null) types.add(type);
    // `type: 7` names no type, so the key counts as reported only when it read.
    const reported = type === null ? [] : [STATE_TYPE_KEY];
    for (const key of unreportedKeys(record, reported)) unreported.add(key);
  }
  return {
    count: value.length,
    types: [...types].sort(),
    unreported: [...unreported].sort(),
  };
}

function readNfsv4Client(client: unknown): Nfsv4Client {
  const record = recordOrNull(client) ?? {};
  const info = recordOrNull(record['info']);
  const states = readStates(record['states']);

  // Built from the keys that produced a value, not from `INFO_KEYS`, so a key
  // whose value a guard rejected is still named as unreported.
  const reported: string[] = [];
  const fromInfo = <T>(key: string, guard: (value: unknown) => T | null): T | null => {
    const value = guard(info?.[key]);
    if (value !== null) reported.push(key);
    return value;
  };

  const address = fromInfo(INFO_KEYS.address, textOrNull);
  // The server's word verbatim; its vocabulary is not closed.
  const status = fromInfo(INFO_KEYS.status, textOrNull);
  // Seconds because the server's own key names the unit.
  const renew = fromInfo(INFO_KEYS.renew, numberOrNull);
  const minorVersion = fromInfo(INFO_KEYS.minorVersion, numberOrNull);

  return {
    id: textOrNull(record['id']),
    address,
    status,
    seconds_from_last_renew: renew,
    minor_version: minorVersion,
    state_count: states.count,
    state_types: states.types,
    // Null, not empty, where `info` was not a record: empty means read in full.
    unreported_info_fields: info === null ? null : unreportedKeys(info, reported),
    unreported_state_fields: states.unreported,
  };
}

export const nfsClients: ReadOnlyTool = {
  name: 'nfs_clients',
  description:
    'The clients reaching this system over NFS right now, read from the ' +
    'running service rather than from configuration. `shares_list` says which ' +
    'NFS exports exist and `share_access` says who is permitted to reach ' +
    'them; neither says whether anything is mounted, which is what this ' +
    'answers. THE TWO NFS VERSIONS ARE REPORTED AS TWO SEPARATE LISTS AND MEAN ' +
    'DIFFERENT THINGS BY "CLIENT" — read the one that applies rather than ' +
    'adding their lengths. `nfsv3` is a list of MOUNTS, not of sessions: ' +
    'NFSv3 is stateless and the server holds no session for a client, so each ' +
    'entry is a host `ip` and one `export` it has, and A HOST WITH SEVERAL ' +
    'EXPORTS MOUNTED APPEARS ONCE PER EXPORT — the length of this list is a ' +
    'number of mounts, never a number of hosts. Because there is no session, ' +
    'an entry is not evidence that the host is doing anything right now, and ' +
    'this tool cannot say how recently it was used. Either field is null where ' +
    'the system reported no value this tool could read; such a row is still ' +
    'listed rather than dropped, because a shorter list would say the mount is ' +
    'not there. `nfsv4` is the registered clients, which the server does track. ' +
    '`id` is the identifier the server knows the client by, and is null where ' +
    'the system reported none this tool could read — a row whose `id` is null ' +
    'is a client the server did not name, not one with no identity. `address` ' +
    'is where it connects from and `status` the word the server used, ' +
    'reported verbatim — THE SET OF WORDS IS NOT CLOSED and one not recognised ' +
    'means the server said something this tool has no reading of. ' +
    '`seconds_from_last_renew` is how long ago the client last renewed its ' +
    'lease, in seconds because the server names that unit itself. ' +
    '`minor_version` is the NFSv4 minor version it negotiated. `state_count` ' +
    'is how many pieces of open state the client holds — opens, locks, ' +
    'delegations — and `state_types` the distinct kinds among them. A ' +
    '`state_count` of 0 is a client that is registered and holding nothing ' +
    'open, which is a different answer from the client not being listed; a ' +
    'non-zero `state_count` beside an empty `state_types` is state this tool ' +
    'could not name rather than state of no kind. BOTH ARE NULL, RATHER THAN 0 ' +
    'AND EMPTY, where the system reported the state list as something other ' +
    'than a list: that is a client whose open state was not read at all, and ' +
    'reading it as one holding nothing open is the one wrong answer here. THE ' +
    'NFSv4 FIELD NAMES ABOVE ' +
    'ARE READ OUT OF TWO OPEN RECORDS AND ARE UNCONFIRMED. The client library ' +
    'types `info` and `states` as records of unknown content, so the keys this ' +
    'tool looks for were taken from what the Linux NFS server publishes and ' +
    'have not been checked against a live system. Nothing from either record ' +
    'is passed through: `unreported_info_fields` and `unreported_state_fields` ' +
    'name — by key name only, never by value — every key the records actually ' +
    'carried WHOSE VALUE IS NOT REPORTED ABOVE, judged per record, which covers ' +
    'a key this tool ' +
    'does not look for and equally a key it does look for whose value was not ' +
    'of the type it reads. IF THE NAMED FIELDS ARE ALL NULL AND THOSE LISTS ' +
    'ARE FULL, the values are in the records under the names listed and this ' +
    'tool did not read them — either the keys are spelled differently on this ' +
    'system, or they are spelled as expected and carry values of another type, ' +
    'and a middleware that parses the per-client text file without coercing ' +
    'would send every value as text. Report that rather than reading the nulls ' +
    'as a client the server knows nothing about. A NULL FIELD BESIDE AN EMPTY ' +
    'LIST IS THE OTHER ANSWER: the record was read and carried nothing under ' +
    'that name. `unreported_info_fields` is null where `info` was not a record ' +
    'at all, and empty where it was read and every key it carried is reported. ' +
    '`unreported_state_fields` IS THE SAME DISTINCTION OVER A LIST AND NOT OVER ' +
    'ONE RECORD: it is null where `states` was not a list, and otherwise is the ' +
    'union of the unreported keys of every entry that was itself a record. ' +
    'Being a union, it names a key some entry did not report even where another ' +
    'entry did — `type` is listed whenever any entry carried one this tool ' +
    'could not read, whether or not `state_types` names a kind read from a ' +
    'different entry. AN ENTRY THAT WAS NOT A RECORD AT ALL LEAVES NO TRACE ' +
    'BEYOND BEING COUNTED: it names no key here, adds no type, and is not ' +
    'distinguishable from an entry that was read. NEITHER LIST HAS A LENGTH ' +
    'THAT CAN BE COMPARED AGAINST `state_count` — `state_types` holds distinct ' +
    'kinds and this one holds key names, so several entries can answer one ' +
    'type and one entry several keys — and this tool reports no count of the ' +
    'entries it could not read. ' +
    '`nfsv3` AND `nfsv4` ARE NULL ' +
    'WHEN THAT VERSION COULD NOT BE READ and empty when it was read and no ' +
    'client was found — never the same answer. The two reads are independent, ' +
    'so a failure of one does not stop the other answering — including a row ' +
    'this tool could not read, which is reported with its fields null rather ' +
    'than raised. `failures` names each read that did not produce a list of ' +
    'clients, as `source` (`nfsv3` or `nfsv4`) and `error`: a read that was ' +
    'rejected carries the reason the system gave, and one that answered with ' +
    'something other than a list says so. ' +
    'ON A SYSTEM WITH THE NFS SERVICE STOPPED THIS TOOL ANSWERS RATHER THAN ' +
    'FAILING, but which answer it gives depends on the middleware and has not ' +
    'been confirmed: where the call is rejected, that list is null with the ' +
    'reason in `failures`; where the call instead succeeds with no rows, the ' +
    'list is empty AND IS INDISTINGUISHABLE HERE FROM A RUNNING SERVICE NOBODY ' +
    'IS CONNECTED TO. `services_status` reports whether the `nfs` service is ' +
    'running and is what to read before treating an empty list as "nobody is ' +
    'using this". This tool states facts and no verdict: whether a share can ' +
    'be taken offline or a service restarted is a reading of these rows and is ' +
    'not a field in them. It does not report NFS export configuration, which ' +
    'is `shares_list`, does not report the NFS service settings, does not ' +
    'report SMB or iSCSI sessions — those are `smb_clients` and `iscsi_list` ' +
    '— and does not disconnect anything.',
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    // Neither read may fail the tool; a failure is named in `failures`.
    const [v3, v4] = await Promise.all([
      readClients('nfsv3', () => firstValueFrom(system.client.api.query('nfs.get_nfs3_clients'))),
      readClients('nfsv4', () => firstValueFrom(system.client.api.query('nfs.get_nfs4_clients'))),
    ]);

    const failures: Failure[] = [];
    if (v3.failure !== null) failures.push(v3.failure);
    if (v4.failure !== null) failures.push(v4.failure);

    return {
      nfsv3: v3.value === null ? null : v3.value.map(readNfsv3Client),
      nfsv4: v4.value === null ? null : v4.value.map(readNfsv4Client),
      failures,
    };
  },
};
