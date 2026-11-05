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
  notAList,
} from '@/tools/common';

/**
 * SMB family: who is reaching the system over SMB right now.
 *
 * `smb.status` is absent from `DefaultApiDirectory`, so it is reached through
 * `client.ops.smbStatus`. On 25.10 the method is private (no roles), so a
 * read-only session is refused and the section reports it.
 *
 * `SESSIONS` and `SHARES` are two reads rather than one `ALL`, whose shape the
 * client does not declare. They are not joined: they are not one snapshot, and
 * a join would drop a share connection whose session the other read missed.
 * `session_id` attributes one to the other instead.
 *
 * The service's run state is read too, because whether `smb.status` rejects or
 * answers `[]` while `cifs` is stopped is unconfirmed.
 */

const NOT_A_LIST = notAList('rows');

const NO_SMB_SERVICE = 'the system listed no `cifs` service';

/** The middleware's own name for the SMB service. */
export const SMB_SERVICE = 'cifs';

/**
 * (unconfirmed) Rows are `Record<string, unknown>`; these are the keys Samba's
 * `smbstatus --json` publishes per session. Its `hostname` key is
 * `ipv4:<address>:<port>`, not a host name, so `remote_machine` is read.
 */
const SESSION_KEYS = {
  sessionId: 'session_id',
  username: 'username',
  address: 'remote_machine',
} as const;

/** The keys of a `SHARES` (tree connect) row; unconfirmed likewise. */
const SHARE_KEYS = {
  sessionId: 'session_id',
  share: 'service',
  address: 'machine',
} as const;

interface Section<T> {
  unavailable: string | null;
  entries: T[] | null;
}

interface SmbSession {
  session_id: string | null;
  username: string | null;
  address: string | null;
  unreported_fields: string[] | null;
}

interface SmbShareConnection {
  session_id: string | null;
  share: string | null;
  address: string | null;
  unreported_fields: string[] | null;
}

/**
 * A session id as text, whether it arrives as a string or a parsed number, so
 * the two sections' ids still compare equal.
 */
function idOrNull(value: unknown): string | null {
  const number = numberOrNull(value);
  return number === null ? textOrNull(value) : String(number);
}

/**
 * Reads named keys out of one open record. `unreported` is built from the keys
 * that produced a value, not from the allowlist, so a right key with a value
 * of the wrong type is still named.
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
  // Null, not empty, where the row was not a record: empty means read in full.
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
 * Called with no options, so the answer should be rows; a count or single row
 * arriving anyway is reported as a failure, never as an empty list.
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

/** The SMB service's run state, through `services_status`'s handler. */
async function readService(system: SystemHandle): Promise<{ unavailable: string | null; state: string | null }> {
  try {
    // The handler answers with a list or throws; each row is still re-read
    // through guards, as a composite does.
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
    '`iscsi_list` — and does not disconnect anything.',
  resultGuidance: SMB_CLIENTS_RESULT_GUIDANCE,
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    // None of the three reads can fail the tool.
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
