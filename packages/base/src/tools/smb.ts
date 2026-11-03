import { firstValueFrom } from 'rxjs';
import type { SmbStatusInfoLevel } from '@truenas/api-client';
import { Role } from '@/interfaces';
import { ReadOnlyTool, SystemHandle } from '@/catalog/tool';
import { servicesStatus } from '@/tools/services';
import {
  errorText,
  numberOrNull,
  recordOrNull,
  textOrNull,
  unreportedKeys,
} from '@/tools/common';

/**
 * SMB family: who is reaching the system over SMB right now.
 *
 * The SMB counterpart of `nfs.ts`, and its own family for the reason that file
 * gives (#98): a live-session row shares no vocabulary with a share's
 * configuration, so it is not a third tool in `shares.ts`.
 *
 * THE SEAM IS `client.ops.smbStatus` AND NOT `api.call`. `smb.status` is absent
 * from `DefaultApiDirectory` — the oldest surface, which `ApiSurface` is — and
 * present on 27+, so `api.call('smb.status', …)` does not compile here. The
 * operation dials the same method on every version, mapping a request object
 * onto its four positional params. On 25.10 the method is PRIVATE: it declares
 * no roles, so a read-only session is refused and the section reports that
 * refusal, which the description states.
 *
 * TWO READS, NOT ONE `ALL`. `SESSIONS` answers who is connected and `SHARES`
 * (tree connects) answers to which share; the client does not declare what
 * `ALL` answers with, and it is the one level whose shape would have to be
 * guessed. Each read is a section with its own `unavailable`, `boot.ts`'s seam,
 * because they fail independently. They are NOT joined into one row per client:
 * a tree connect whose session the other read did not list — the two are not
 * one snapshot — would be dropped by a join, and a shorter list there says
 * nobody has that share open (#93). Each row carries `session_id` instead, which
 * is what attributes a share connection to a client.
 *
 * THE THIRD SECTION IS THE SERVICE'S RUN STATE, which is where this diverges
 * from `nfs_clients`. Whether `smb.status` rejects or answers `[]` while `cifs`
 * is stopped is unconfirmed, and an empty list from the second is otherwise
 * indistinguishable from a running service nobody is connected to. The state is
 * read by composing `services_status`'s handler (#44), so it is that tool's
 * reading of a service rather than a second one.
 *
 * NOTHING HERE MUTATES: closing a session or a file is out of scope, and so are
 * `LOCKS`, `BYTERANGE` and `NOTIFICATIONS`, which carry file paths.
 */

/** What a read that answered with something other than a list is reported as. */
const NOT_A_LIST = 'the system answered with something other than a list of rows';

/** What the service section says where `services_status` listed no SMB service. */
const NO_SMB_SERVICE = 'the system listed no `cifs` service';

/** The middleware's own name for the SMB service, as `services_status` reports it. */
export const SMB_SERVICE = 'cifs';

/**
 * The keys of a `SESSIONS` row this tool reads.
 *
 * THESE ARE UNCONFIRMED, under #98's rule. The client types every row as
 * `Record<string, unknown>` and no live system was available, so the names are
 * the ones Samba's `smbstatus --json` publishes per session, which is where the
 * middleware's rows come from. `remote_machine` is the address; the `hostname`
 * key there is `ipv4:<address>:<port>` rather than a host name, and is not read.
 * A wrong guess costs nulls, and `unreported_fields` makes it visible.
 */
const SESSION_KEYS = {
  sessionId: 'session_id',
  username: 'username',
  address: 'remote_machine',
} as const;

/** The keys of a `SHARES` (tree connect) row this tool reads; unconfirmed likewise. */
const SHARE_KEYS = {
  sessionId: 'session_id',
  share: 'service',
  address: 'machine',
} as const;

/** One section: what was read, or why it could not be. */
interface Section<T> {
  unavailable: string | null;
  entries: T[] | null;
}

/** One SMB session, as this tool reports it. */
interface SmbSession {
  session_id: string | null;
  username: string | null;
  address: string | null;
  unreported_fields: string[] | null;
}

/** One share connection, as this tool reports it. */
interface SmbShareConnection {
  session_id: string | null;
  share: string | null;
  address: string | null;
  unreported_fields: string[] | null;
}

/**
 * A session id as text. `smbstatus` publishes it as a string, and a middleware
 * that parses it into a number is read too, so the two sections' ids still
 * compare equal — they are what attributes a share connection to a client.
 */
function idOrNull(value: unknown): string | null {
  const number = numberOrNull(value);
  return number === null ? textOrNull(value) : String(number);
}

/**
 * Reads named keys out of one open record, and names the keys it carried whose
 * value was not reported — built from the keys that produced a value, never
 * from the allowlist (#98).
 */
function readKeys<K extends string>(
  row: unknown,
  keys: Record<K, string>,
  guards: Record<K, (value: unknown) => string | null>,
): { values: Record<K, string | null>; unreported: string[] | null } {
  const record = recordOrNull(row);
  const reported: string[] = [];
  const values = {} as Record<K, string | null>;
  for (const field of Object.keys(keys) as K[]) {
    const value = record === null ? null : guards[field](record[keys[field]]);
    if (value !== null) reported.push(keys[field]);
    values[field] = value;
  }
  // Null rather than empty where the row was not a record at all: empty says
  // it was read and every key it carried is reported.
  return { values, unreported: record === null ? null : unreportedKeys(record, reported) };
}

function readSession(row: unknown): SmbSession {
  const { values, unreported } = readKeys(row, SESSION_KEYS, {
    sessionId: idOrNull,
    username: textOrNull,
    address: textOrNull,
  });
  return {
    session_id: values.sessionId,
    username: values.username,
    address: values.address,
    unreported_fields: unreported,
  };
}

function readShareConnection(row: unknown): SmbShareConnection {
  const { values, unreported } = readKeys(row, SHARE_KEYS, {
    sessionId: idOrNull,
    share: textOrNull,
    address: textOrNull,
  });
  return {
    session_id: values.sessionId,
    share: values.share,
    address: values.address,
    unreported_fields: unreported,
  };
}

/**
 * One `smb.status` read at one info level, with a failure named rather than
 * thrown.
 *
 * Called with no filters and no options, which is what makes the middleware
 * answer with rows: `{ count: true }` gives a number and `{ get: true }` one
 * row. Either of those arriving anyway is the read failing, never an empty
 * list, so a non-list is reported exactly as a rejection is.
 */
async function readLevel<T>(
  system: SystemHandle,
  infoLevel: SmbStatusInfoLevel,
  read: (row: unknown) => T,
): Promise<Section<T>> {
  try {
    const rows: unknown = await firstValueFrom(system.client.ops.smbStatus({ infoLevel }));
    if (!Array.isArray(rows)) return { unavailable: NOT_A_LIST, entries: null };
    return { unavailable: null, entries: rows.map(read) };
  } catch (reason) {
    return { unavailable: errorText(reason), entries: null };
  }
}

/** The SMB service's run state, as `services_status` reports it. */
async function readService(system: SystemHandle): Promise<{ unavailable: string | null; state: string | null }> {
  try {
    // The handler maps a list, so it answers with one or throws. Each row is
    // still re-read through guards by name, as a composite does (#44).
    const rows = (await servicesStatus.handler({ system }, {})) as unknown[];
    const row = rows
      .map(recordOrNull)
      .find((entry) => textOrNull(entry?.['service']) === SMB_SERVICE);
    if (!row) return { unavailable: NO_SMB_SERVICE, state: null };
    return { unavailable: null, state: textOrNull(row['state']) };
  } catch (reason) {
    return { unavailable: errorText(reason), state: null };
  }
}

/** How to read the result; carried in the description and with the result. */
const SMB_CLIENTS_RESULT_GUIDANCE =
  'THREE SECTIONS, EACH A SEPARATE READ THAT CAN FAIL ON ITS OWN, each ' +
  'carrying `unavailable`: null where it was read, otherwise why not — and ' +
  'then every other field in that section is null because it was not read. ' +
  '`smb_service.state` is the word `services_status` reports for the `cifs` ' +
  'service, verbatim. `sessions.entries` is one entry per SMB session: ' +
  '`username` is the account it is connected as and `address` where it ' +
  'connects from, each null where the system reported none this tool could ' +
  'read. `share_connections.entries` is one entry per share a session has ' +
  'open: `share` is the share name. A share connection belongs to the ' +
  'session whose `session_id` it carries; the two lists are separate reads, ' +
  'so one can name a session the other does not list, and nothing is dropped ' +
  'for that. `entries` IS NULL WHEN THE SECTION COULD NOT BE READ AND EMPTY ' +
  'WHEN IT WAS READ AND NOTHING WAS CONNECTED — never the same answer. A ' +
  'system answering with a count or a single object is reported as ' +
  'unreadable, not as no clients. AN EMPTY `sessions.entries` MEANS NOBODY ' +
  'IS CONNECTED ONLY BESIDE A `smb_service.state` OF `RUNNING`: beside any ' +
  'other state the service is not serving, and with the service section ' +
  'unavailable whether it is serving is not established. The row field names ' +
  'are UNCONFIRMED against a live system, so nothing from a row is passed ' +
  'through: `unreported_fields` names — by key only, never by value — every ' +
  'key the row carried whose value is not reported, and is null where the ' +
  'row was not a record. NAMED FIELDS ALL NULL BESIDE A FULL ' +
  '`unreported_fields` is this tool not fitting the system, not a client the ' +
  'system knows nothing about. On TrueNAS 25.10 `smb.status` is private and ' +
  'refuses a read-only credential; that arrives as the reason in ' +
  '`unavailable`. This tool states no verdict on whether a share can be taken ' +
  'offline.';

export const smbClients: ReadOnlyTool = {
  name: 'smb_clients',
  description:
    'The clients connected to this system over SMB right now, read from the ' +
    'running service rather than from configuration: each session with the ' +
    'account and address it connects from, and each share it has open. ' +
    '`shares_list` says which SMB shares exist and `share_access` who may ' +
    'reach them; neither says whether anyone is connected, which is what this ' +
    'answers. It also reports whether the SMB service is running, so a stopped ' +
    'service is not mistaken for nobody connected. It does not report open ' +
    'files or locks, signing or encryption, or the SMB service settings, does ' +
    'not report NFS or iSCSI sessions — those are `nfs_clients` and ' +
    '`iscsi_list` — and does not disconnect anything. ' +
    SMB_CLIENTS_RESULT_GUIDANCE,
  resultGuidance: SMB_CLIENTS_RESULT_GUIDANCE,
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    // All three are issued before any is awaited, and none can fail the tool.
    const [smbService, sessions, shareConnections] = await Promise.all([
      readService(system),
      readLevel(system, 'SESSIONS', readSession),
      readLevel(system, 'SHARES', readShareConnection),
    ]);
    return {
      smb_service: smbService,
      sessions,
      share_connections: shareConnections,
    };
  },
};
