import { firstValueFrom } from 'rxjs';
import { Role } from '@/interfaces';
import { MutatingTool, PlanStep, ReadOnlyTool, SystemHandle, ToolContext } from '@/catalog/tool';
import {
  agreement,
  booleanOrNull,
  errorText,
  isMissingMethod,
  NONE_REPORTED,
  numberOrNull,
  optionalCaution,
  plural,
  readStep,
  recordOrNull,
  refuseArgs,
  rowWithId,
  strictTextList,
  switchOutcome,
  switchSentence,
  textOrNull,
  plainPathArg,
  requiredId,
} from '@/tools/common';
import {
  type AccountAccess,
  accountAccess,
  plannedSmbAccess,
  readAccount,
} from '@/tools/share-account-access';
import {
  nameReadStep,
  netbiosName,
  type NfsAddresses,
  nfsAddresses,
  SHARE_ADDRESS_GUIDANCE,
  shareHost,
  type SmbAddresses,
  smbAddresses,
  systemHostname,
} from '@/tools/share-address';
import { SMB_SERVICE_GUIDANCE, smbServiceAfterCreate, smbServicePlan } from '@/tools/smb-share-service';
import { smbAccessStep, webUiSentence } from '@/tools/web-ui';

/**
 * Shares family. SMB and NFS are independent middleware namespaces, merged here
 * into one list with a `protocol` field. iSCSI and NVMe-oF export block devices
 * rather than paths and are not here.
 */

type Protocol = 'SMB' | 'NFS';

interface Share {
  protocol: Protocol;
  id: number;
  name: string | null;
  path: string | null;
  enabled: boolean | null;
  comment: string | null;
}

/**
 * A protocol whose shares could not be listed. Reported rather than thrown: the
 * two queries fail independently, and one failing must not hide the other.
 */
interface Failure {
  protocol: Protocol;
  error: string;
}

interface Attempt {
  rows: AccessTarget[];
  failure: Failure | null;
}

/**
 * What an NFS export restricts beyond its path's ACL: which machines may mount
 * it, and the map fields that replace the id before the ACL is consulted.
 */
export interface NfsExport {
  hosts: string[] | null;
  networks: string[] | null;
  mapall_user: string | null;
  mapall_group: string | null;
  maproot_user: string | null;
  maproot_group: string | null;
}

/**
 * An SMB share's host rules, applied before either ACL. They live under
 * `options`, whose shape differs by share purpose: the client declares them on
 * the legacy shape only, the middleware accepts them on all, so `options` is
 * read as an untyped record.
 */
interface SmbShare {
  hosts_allow: string[] | null;
  hosts_deny: string[] | null;
}

/**
 * One share and what its record says about reaching it. `shares_list` and
 * `share_access` share this one mapping so they cannot name a share differently.
 */
interface AccessTarget {
  share: Share;
  /** Read-only however the ACL reads, or null where the switch was not readable. */
  readOnly: boolean | null;
  smb: SmbShare | null;
  nfs: NfsExport | null;
}

/**
 * A host or network restriction list, whole or null. `[]` means ANY machine may
 * reach the share, so it is reported only where the system sent an empty list;
 * an absent field or an unreadable entry is null, never a shorter list, which
 * would fail open.
 */
function restrictionList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const restrictions = value.filter(
    (item): item is string => typeof item === 'string' && item.length > 0,
  );
  return restrictions.length === value.length ? restrictions : null;
}

/** Unreadable `options` give both lists null, never an open share. */
function smbHostRules(options: unknown): SmbShare {
  const record =
    options !== null && typeof options === 'object' ? (options as Record<string, unknown>) : {};
  return {
    hosts_allow: restrictionList(record['hostsallow']),
    hosts_deny: restrictionList(record['hostsdeny']),
  };
}

async function smbTargets(system: SystemHandle): Promise<AccessTarget[]> {
  const shares = await firstValueFrom(system.client.api.query('sharing.smb.query'));
  return shares.map((share) => ({
    share: {
      protocol: 'SMB' as const,
      id: share.id,
      name: textOrNull(share.name),
      // An external share's path is the literal `EXTERNAL` (a redirect to
      // another server), passed through rather than nulled.
      path: textOrNull(share.path),
      // Optional on the client type; an unread switch is null, never a default.
      enabled: share.enabled ?? null,
      comment: textOrNull(share.comment),
    },
    readOnly: share.readonly ?? null,
    smb: smbHostRules(share.options),
    nfs: null,
  }));
}

async function nfsTargets(system: SystemHandle): Promise<AccessTarget[]> {
  const shares = await firstValueFrom(system.client.api.query('sharing.nfs.query'));
  return shares.map((share) => ({
    share: {
      protocol: 'NFS' as const,
      id: share.id,
      // An NFS export has no name field; the path is not repeated as one.
      name: null,
      path: textOrNull(share.path),
      enabled: share.enabled ?? null,
      comment: textOrNull(share.comment),
    },
    readOnly: share.ro ?? null,
    smb: null,
    nfs: {
      hosts: restrictionList(share.hosts),
      networks: restrictionList(share.networks),
      mapall_user: textOrNull(share.mapall_user),
      mapall_group: textOrNull(share.mapall_group),
      maproot_user: textOrNull(share.maproot_user),
      maproot_group: textOrNull(share.maproot_group),
    },
  }));
}

/** One protocol's shares, with a failure caught and named rather than thrown. */
async function attempt(
  protocol: Protocol,
  read: () => Promise<AccessTarget[]>,
): Promise<Attempt> {
  try {
    return { rows: await read(), failure: null };
  } catch (reason) {
    return { rows: [], failure: { protocol, error: errorText(reason) } };
  }
}

export const sharesList: ReadOnlyTool = {
  name: 'shares_list',
  description:
    'Every SMB and NFS share on the system, in one list. `protocol` is `SMB` ' +
    'or `NFS` and says which of the two the share is served by; the two are ' +
    'separate configurations in TrueNAS and a path can be shared over both at ' +
    'once, appearing here once per protocol. `id` is the share\'s numeric ' +
    'identity WITHIN ITS PROTOCOL — an SMB share and an NFS export can carry ' +
    'the same id, so a share is identified by `protocol` and `id` together. ' +
    '`name` is the SMB share name, the name clients connect to. It is ALWAYS ' +
    'null on an NFS export: NFS identifies an export by the path it exports ' +
    'and the system holds no name for one, so a null there is a fact about the ' +
    'protocol rather than a share nobody named. `path` is the filesystem path ' +
    'being shared, which matches `mountpoint` in `storage_list_datasets` where ' +
    'the share is of a dataset. On an SMB share it can instead be the literal ' +
    '`EXTERNAL`, which is a share that redirects clients to another server ' +
    'rather than serving a path on this one. It is null only where the system ' +
    'reported no path at all. `enabled` is whether the share is switched on. A ' +
    'disabled share is LISTED and reported `enabled: false` rather than ' +
    'omitted, because a share nobody switched back on is exactly the one worth ' +
    'finding; null is a switch the system reported no value for, which is not ' +
    'the same answer as false. `comment` is the description the share was ' +
    'given and is null where it has none. `failures` reports a protocol whose ' +
    'query failed, as `protocol` and `error`. It is empty when both were read. ' +
    'WHILE IT IS NOT EMPTY THE LIST IS INCOMPLETE: every share of the protocol ' +
    'named there is missing, and a share not appearing is not evidence that it ' +
    'does not exist. One protocol failing does not hide the other, which is ' +
    'why the failure is reported here instead of being raised — but if neither ' +
    'could be read this tool raises an error rather than answering with an ' +
    'empty list. This tool says what is shared and from where, not who may ' +
    'reach it: the SMB share ACL and the NFS host and network restrictions are ' +
    'not among these fields. iSCSI targets and NVMe-oF subsystems are not ' +
    'shares in this sense and are not listed. `addresses` on each share is ' +
    'where a computer opens it: `windows`, `url` and `by_name` on an SMB ' +
    'share, `address` and `by_name` on an NFS export.',
  resultGuidance: SHARE_ADDRESS_GUIDANCE,
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    const attempts = await Promise.all([
      attempt('SMB', () => smbTargets(system)),
      attempt('NFS', () => nfsTargets(system)),
    ]);
    const shares: Share[] = [];
    const failures: Failure[] = [];
    for (const attempted of attempts) {
      // The share half only; restrictions and mappings belong to `share_access`.
      shares.push(...attempted.rows.map((target) => target.share));
      if (attempted.failure !== null) failures.push(attempted.failure);
    }
    // With nothing read, an empty `shares` would read as a system sharing nothing.
    if (failures.length === attempts.length) {
      throw new Error(
        `no share could be listed: ${failures
          .map((failure) => `${failure.protocol}: ${failure.error}`)
          .join('; ')}`,
      );
    }
    return { shares: await withAddresses(system, shares), failures };
  },
};

/** The system's name is read only for a protocol that has a share to name. */
async function withAddresses(
  system: SystemHandle,
  shares: Share[],
): Promise<(Share & { addresses: SmbAddresses | NfsAddresses })[]> {
  const has = (protocol: Protocol) => shares.some((share) => share.protocol === protocol);
  const [host, netbios, hostname] = await Promise.all([
    shareHost(system),
    has('SMB') ? netbiosName(system) : null,
    has('NFS') ? systemHostname(system) : null,
  ]);
  return shares.map((share) => ({
    ...share,
    addresses:
      share.protocol === 'SMB'
        ? smbAddresses(share.name, host, netbios)
        : nfsAddresses(share.path, host, hostname),
  }));
}

/**
 * `share_access`: who may reach one share. SMB has host rules, a share-level
 * ACL and the path's filesystem ACL; NFS has host and network restrictions and
 * the same filesystem ACL. Access is the narrowest of them, so none is
 * presented as the whole answer.
 */

interface Selector {
  share: string;
  protocol: Protocol | null;
  account: string | null;
}

/** One entry of the ACL on a share's path. */
export interface AccessEntry {
  tag: string | null;
  name: string | null;
  id: number | null;
  access: 'ALLOW' | 'DENY' | null;
  permissions: string[] | null;
  children_only: boolean | null;
}

export interface Acl {
  type: string | null;
  trivial: boolean | null;
  owner_user: string | null;
  owner_uid: number | null;
  owner_group: string | null;
  owner_gid: number | null;
  entries: AccessEntry[] | null;
}

/**
 * TrueNAS writes `-1` on an entry whose tag is the principal (`owner@`,
 * `group@`, `everyone@`), so a negative id is reported as no id.
 */
function principalId(value: unknown): number | null {
  const id = numberOrNull(value);
  return id === null || id < 0 ? null : id;
}

/**
 * An entry's permissions by name. Shapes: an NFS4 preset (`{ BASIC:
 * 'FULL_CONTROL' }`), or a boolean set (NFS4 or POSIX). An empty list is a set
 * holding nothing (a POSIX `OTHER` can be `{ READ: false, ... }`); a set this
 * cannot read, even in part, is null, never empty or shorter.
 */
function permissionNames(perms: unknown): string[] | null {
  if (perms === null || typeof perms !== 'object') return null;
  const record = perms as Record<string, unknown>;
  if ('BASIC' in record) {
    const basic = textOrNull(record['BASIC']);
    return basic === null ? null : [basic];
  }
  const names = Object.keys(record);
  if (names.length === 0) return null;
  if (!names.every((name) => typeof record[name] === 'boolean')) return null;
  return names.filter((name) => record[name] === true);
}

/**
 * Whether an entry only applies to what is created inside the path: POSIX
 * `default`, NFS4 `INHERIT_ONLY`. An NFS4 preset flag (`INHERIT`/`NOINHERIT`) is
 * never inherit-only.
 */
function childrenOnly(ace: Record<string, unknown>): boolean | null {
  if (typeof ace['default'] === 'boolean') return ace['default'];
  const flags = ace['flags'];
  if (flags === null || typeof flags !== 'object') return null;
  const record = flags as Record<string, unknown>;
  if ('BASIC' in record) return textOrNull(record['BASIC']) === null ? null : false;
  const inheritOnly = record['INHERIT_ONLY'];
  // Absent means unset; present but not a boolean is unread, not false.
  if (inheritOnly === undefined) return false;
  return typeof inheritOnly === 'boolean' ? inheritOnly : null;
}

/**
 * Read as an untyped record rather than the `NFS4ACE | POSIXACE` union, whose
 * arms carry different keys. An unreadable entry is kept as nulls, not dropped.
 */
function accessEntry(ace: unknown): AccessEntry {
  const row = ace !== null && typeof ace === 'object' ? (ace as Record<string, unknown>) : {};
  const access = row['type'];
  return {
    tag: textOrNull(row['tag']),
    name: textOrNull(row['who']),
    id: principalId(row['id']),
    access: access === 'ALLOW' || access === 'DENY' ? access : null,
    permissions: permissionNames(row['perms']),
    children_only: childrenOnly(row),
  };
}

/** The fields are named in the parameter type so a client rename fails to compile. */
function mapAcl(row: {
  acltype: string;
  trivial: boolean;
  user: string | null;
  group: string | null;
  uid: number | null;
  gid: number | null;
  acl: unknown;
}): Acl {
  return {
    type: textOrNull(row.acltype),
    trivial: typeof row.trivial === 'boolean' ? row.trivial : null,
    owner_user: textOrNull(row.user),
    owner_uid: numberOrNull(row.uid),
    owner_group: textOrNull(row.group),
    owner_gid: numberOrNull(row.gid),
    // A `DISABLED` path has no ACL in force (the unread mode bits govern), so
    // the `[]` beside it is not reported as an ACL granting nobody.
    entries:
      row.acltype === 'DISABLED' || !Array.isArray(row.acl)
        ? null
        : (row.acl as unknown[]).map(accessEntry),
  };
}

/**
 * The ACL on a share's path, or why not. A failure is returned rather than
 * thrown: the rest of the answer is still worth having.
 */
export async function readAcl(
  system: SystemHandle,
  path: string | null,
): Promise<{ acl: Acl | null; error: string | null }> {
  if (path === null) {
    return { acl: null, error: 'the system reported no path for this share, so it has no ACL' };
  }
  if (path === 'EXTERNAL') {
    return {
      acl: null,
      error:
        'this share redirects clients to another server rather than serving a path on this ' +
        'system, so the rights it gives are held there and not here',
    };
  }
  try {
    // [path, simplified, resolve_ids]: `simplified` collapses a set into its
    // preset name where one exists; `resolve_ids` names uids and gids.
    const acl = await firstValueFrom(
      system.client.api.call('filesystem.getacl', [path, true, true]),
    );
    return { acl: mapAcl(acl), error: null };
  } catch (reason) {
    return { acl: null, error: errorText(reason) };
  }
}

/**
 * One SMB share-level ACL entry. The middleware fills whichever of `name`,
 * `id`/`kind` and `sid` it has; an entry with none is kept, not dropped.
 */
export interface ShareAclEntry {
  name: string | null;
  id: number | null;
  kind: 'USER' | 'GROUP' | null;
  sid: string | null;
  access: 'ALLOWED' | 'DENIED' | null;
  permission: string | null;
}

function shareAclEntry(entry: unknown): ShareAclEntry {
  const row = entry !== null && typeof entry === 'object' ? (entry as Record<string, unknown>) : {};
  const who = row['ae_who_id'];
  const identity = who !== null && typeof who === 'object' ? (who as Record<string, unknown>) : {};
  const kind = identity['id_type'];
  const access = row['ae_type'];
  return {
    name: textOrNull(row['ae_who_str']),
    id: numberOrNull(identity['id']),
    kind: kind === 'USER' || kind === 'GROUP' ? kind : null,
    sid: textOrNull(row['ae_who_sid']),
    access: access === 'ALLOWED' || access === 'DENIED' ? access : null,
    permission: textOrNull(row['ae_perm']),
  };
}

/**
 * The SMB share-level ACL, a gate in front of the filesystem ACL. Both halves
 * are null on an NFS export, which has no such layer.
 */
async function readShareAcl(
  system: SystemHandle,
  share: Share,
): Promise<{ entries: ShareAclEntry[] | null; error: string | null }> {
  if (share.protocol !== 'SMB') return { entries: null, error: null };
  if (share.name === null) {
    return {
      entries: null,
      error: 'the system reported no name for this share, and the share ACL is read by name',
    };
  }
  try {
    const acl = await firstValueFrom(
      system.client.api.call('sharing.smb.getacl', [{ share_name: share.name }]),
    );
    const entries: unknown = acl.share_acl;
    if (!Array.isArray(entries)) {
      // An empty share-level ACL allows nobody, so a missing one is not `[]`.
      return {
        entries: null,
        error: 'the system reported no share-level ACL, so what it allows is not known here',
      };
    }
    return { entries: entries.map(shareAclEntry), error: null };
  } catch (reason) {
    return { entries: null, error: errorText(reason) };
  }
}

function parseSelector(args: Record<string, unknown>): Selector {
  const share = textOrNull(args['share']);
  if (share === null) {
    throw new Error(
      'share is required: the name of an SMB share, or the exported path of an NFS export',
    );
  }
  const rawAccount = args['account'];
  const account = textOrNull(rawAccount);
  if (rawAccount !== undefined && rawAccount !== null && account === null) {
    throw new Error('account must be the username of an account on the system');
  }
  const protocol = args['protocol'];
  if (protocol === undefined || protocol === null) return { share, protocol: null, account };
  if (protocol !== 'SMB' && protocol !== 'NFS') {
    throw new Error(`protocol must be "SMB" or "NFS", not ${JSON.stringify(protocol)}`);
  }
  return { share, protocol, account };
}

/** By name or path: an NFS export has no name and is identified by its path. */
function selects(selector: Selector, share: Share): boolean {
  if (selector.protocol !== null && share.protocol !== selector.protocol) return false;
  return share.name === selector.share || share.path === selector.share;
}

/** Names any protocol whose list could not be read, so "not found" is not overstated. */
function noMatch(selector: Selector, failures: Failure[]): Error {
  const scope = selector.protocol === null ? '' : ` ${selector.protocol}`;
  const notFound = `no${scope} share is named "${selector.share}" or exports that path`;
  if (failures.length === 0) return new Error(notFound);
  return new Error(
    `${notFound}, and it may be one that could not be looked up: ${failures
      .map((failure) => `${failure.protocol}: ${failure.error}`)
      .join('; ')}`,
  );
}

function ambiguous(selector: Selector, matches: AccessTarget[]): Error {
  return new Error(
    `"${selector.share}" matches ${matches.length} shares — ` +
      `${matches.map((match) => `${match.share.protocol} share ${match.share.id}`).join(', ')}. ` +
      'Ask again with the protocol argument, or with the SMB share name rather than its path.',
  );
}

/** Ends both the description and the guidance: it matters before and after the call. */
const SHARE_ACCESS_LIMITS =
  'This tool reads access and changes none of it. It does not report Unix mode ' +
  'bits, the SMB service\'s own bind addresses, which users are members of a ' +
  'group named here (except the one `account` names), whether a dataset is ' +
  'locked by encryption or set read-only as a ZFS property, whether the SMB ' +
  'or NFS service is running, or how the NFS server resolves the groups a ' +
  'client sends — so a principal this reports as having access can still be ' +
  'stopped by something outside these fields, and this is an upper bound on ' +
  'access rather than a proof of it.';

const SHARE_ACCESS_RESULT_GUIDANCE =
  '`failures` reports a protocol whose ' +
  'share list could not be read, as `protocol` and `error`, and is empty ' +
  'when both were read. WHILE IT IS NOT EMPTY THIS ANSWER MAY NOT BE THE ' +
  'ONLY ONE: the search for a second match ran over a list that was never ' +
  'read, so a share of the protocol named there may also answer to the ' +
  'string given, and the error this tool would otherwise raise is one it ' +
  'could not detect. `protocol`, `id`, `name`, `path` ' +
  'and `enabled` identify the share and mean exactly what they mean in ' +
  '`shares_list`, including that `name` is ALWAYS null on an NFS export and ' +
  'that a disabled share reaches nobody whatever the rest of this says. ' +
  'ACCESS IS THE NARROWEST OF EVERYTHING BELOW, not any one field: a share ' +
  'is reached only by a principal that every layer reporting on it allows. ' +
  '`read_only` true CAPS EVERY WRITE PERMISSION reported anywhere below — the ' +
  'share or export is served read-only whatever its ACLs say — and null is a ' +
  'switch the system reported no value for, which is not the same as false. ' +
  '`smb` is the SMB share record\'s own say in WHICH MACHINES may reach it, ' +
  'applied by the SMB service before either ACL below is consulted, and is ' +
  'null on an NFS export, which is not served by that service. Within it, ' +
  '`hosts_allow` and `hosts_deny` are the share\'s host patterns — names, ' +
  'addresses or subnets — and where both name a machine the SMB service lets ' +
  'it in, `hosts_allow` being the one it applies first. AN EMPTY LIST MEANS ' +
  'NO RULE OF THAT KIND, so two empty lists mean no machine is turned away ' +
  'here. Null is not that: it means the system reported no list this tool ' +
  'could read — the field absent, the share\'s `options` absent, or a list ' +
  'holding something that is not a host pattern — and it is NOT evidence ' +
  'that the share is unrestricted. `nfs` is the export record\'s own say in ' +
  'who may reach it, and is null on ' +
  'an SMB share, where the protocol has none of it. Within it, `hosts` and ' +
  '`networks` are which machines may mount the export at all. AN EMPTY LIST ' +
  'MEANS UNRESTRICTED — an empty `hosts` and an empty `networks` together ' +
  'mean any machine that can reach this server may mount it, which is the ' +
  'opposite of nobody. Null is neither: it means the system reported no list ' +
  'this tool could read — the field absent, or a list holding an entry that ' +
  'is not a host or a network, since a restriction reported in part is a ' +
  'different restriction — and it is NOT evidence that the export is ' +
  'unrestricted. `mapall_user` and `mapall_group`, when ' +
  'set, REPLACE THE IDENTITY OF EVERY REQUEST arriving over the export with ' +
  'that account before the ACL below is consulted, so the ACL then answers ' +
  'for that one account and not for whoever connected; `maproot_user` and ' +
  '`maproot_group` do the same for root alone. Each is null where no such ' +
  'mapping is set. `share_acl` is the SMB SHARE-LEVEL ACL, a separate gate in ' +
  'front of the filesystem one that can DENY what the path grants, so a ' +
  'principal allowed below may still be refused here. It and ' +
  '`share_acl_error` are BOTH null on an NFS export, which has no such layer; ' +
  'on an SMB share exactly one of them is non-null. Each of its entries names ' +
  'a principal in whichever of three ways the system had — `name` the ' +
  'resolved account, `id` with `kind` (`USER` or `GROUP`) the local numeric ' +
  'id, and `sid` the Windows security identifier of a domain principal — and ' +
  'an entry that resolved to none of them is reported empty rather than ' +
  'dropped. `access` is `ALLOWED` or `DENIED`, and `permission` is `FULL`, ' +
  '`CHANGE`, `READ` or `CUSTOM`. AN EMPTY `share_acl` IS A SHARE-LEVEL ACL ' +
  'THAT ALLOWS NOBODY, not a share without one — a share that carries no ' +
  'share-level ACL reports null with a reason in `share_acl_error`. `acl` is ' +
  'the filesystem ACL on `path`, which ' +
  'is what decides what each principal may do once connected: over SMB it ' +
  'applies to whoever the share ACL above already let through, and over NFS ' +
  'to the ids arriving from a machine the restrictions already let in, after ' +
  'any mapping. EXACTLY ONE of `acl` and `acl_error` is ' +
  'non-null: `acl_error` says in words why the ACL could not be read, and an ' +
  'unread ACL is never presented as an empty one. Within `acl`, `type` is ' +
  '`NFS4`, `POSIX1E`, or `DISABLED` for a path whose ACLs are switched off — ' +
  'there `entries` is ALWAYS null, whatever list the system reports beside ' +
  'it, because no ACL is in force: access is governed by the Unix mode bits, ' +
  'which this tool does not read, so it can say nothing about who has access ' +
  '— or null where the system named no type, which leaves the entries below ' +
  'readable but says nothing about which vocabulary they are in. ' +
  '`trivial` true means the ACL grants nothing beyond the owner, the owning ' +
  'group and everyone else. `owner_user` and `owner_group` are the names of ' +
  'the path\'s owner, with `owner_uid` and `owner_gid` the raw ids, and they ' +
  'are who the `owner@`, `group@`, `USER_OBJ` and `GROUP_OBJ` entries refer ' +
  'to. Each of `entries` is one entry of that ACL: an empty list is an ACL ' +
  'that holds no entry, and null is either the `DISABLED` path above or a ' +
  'list the system did not report in a form this tool could read — never ' +
  'evidence that the ACL grants nothing. `tag` says what kind, and ' +
  'the two ACL types use different words for it. On an NFS4 ACL it is `USER` ' +
  'or `GROUP`, which name a principal, or `owner@`, `group@` or `everyone@`, ' +
  'where the tag IS the principal. On a POSIX ACL it is `USER` or `GROUP`, ' +
  'or `USER_OBJ`, `GROUP_OBJ` and `OTHER` — the path\'s owner, its owning ' +
  'group, and everyone else — or `MASK`, which is NOT a principal at all but ' +
  'a ceiling on the others, described under `permissions`. `id` is ALWAYS ' +
  'null on a tag that is its own principal and on `MASK`: the system writes ' +
  '-1 there, which is reported as null because no account holds it. `name` ' +
  'is null on those tags too, since they name no separate account for the ' +
  'system to resolve — a null on one of them is the tag\'s nature rather ' +
  'than a principal that would not resolve. On a `USER` or `GROUP` ' +
  'entry `name` is the resolved account or group name and `id` is its raw ' +
  'numeric id; an id that resolved to no name is reported as `id` beside a ' +
  'null `name` and IS NEVER DROPPED, so only a `USER` or `GROUP` entry with ' +
  'neither is one whose principal could not be read. `access` is `ALLOW` or ' +
  '`DENY` on an NFS4 ACL and null on a POSIX one, which has no deny entries. ' +
  '`permissions` names what THE ENTRY ITSELF carries, in the ACL type\'s own ' +
  'vocabulary — a single preset such as `FULL_CONTROL` or `MODIFY`, or ' +
  'individual names such as `READ_DATA` and `WRITE_ACL` on NFS4 and `READ`, ' +
  '`WRITE` and `EXECUTE` on POSIX. ON A POSIX ACL CARRYING A `MASK` ENTRY ' +
  'THAT IS NOT YET THE EFFECTIVE RIGHT: a `USER`, `GROUP` or `GROUP_OBJ` ' +
  'entry grants only what it and the `MASK` entry both name, so the two are ' +
  'read together and an entry can appear to hold more than it does. NFS4 has ' +
  'no mask and no such step. An empty list is an entry that names ' +
  'permissions and holds none of them; null is one whose permissions could ' +
  'not be read, and is not evidence that it grants nothing. ' +
  '`children_only` true means the ' +
  'entry GRANTS NOTHING ON THIS PATH and exists to be inherited by what is ' +
  'created inside it, so its principal does not have the access it appears to ' +
  'have; null is an entry whose inheritance could not be read. `account` is ' +
  'null unless an account was named. Where one was, it is that account\'s ' +
  'answer, weighed through every layer above: `username`; `uid`; `groups`, ' +
  'every group it is in as `name` and `gid`, its primary group first, or null ' +
  'where its memberships could not be read; `access`, which is `NONE`, ' +
  '`READ`, `READ_WRITE`, `WRITE_ONLY`, or `UNKNOWN` WHERE EITHER RIGHT COULD ' +
  'NOT BE ESTABLISHED. `read` and `write` each carry `allowed` (true, false, ' +
  'or null for not established) and `reasons`. FALSE IS A FINDING: `reasons` ' +
  'names the ONE layer or entry that refuses it — a disabled share, an ' +
  'account whose `smb` flag is off or that is locked, a read-only share, or ' +
  'the share-level or filesystem ACL entry, by its position and principal — ' +
  'and that refusal stands whatever else could not be read. TRUE IS THE ' +
  'WEAKER CLAIM that no layer this tool reads refuses it; `reasons` then ' +
  'names the ACL entries that grant it, which may name a GROUP the account ' +
  'is in, and the things listed as not read at the end of this text can ' +
  'still refuse it. Where it is null, `reasons` names everything that could ' +
  'not be settled. ' +
  'The share-level ACL is weighed in order as Samba weighs it, the first ' +
  'entry naming the account and the right deciding; an NFS4 ACL in order, the first entry naming the account and the ' +
  'right deciding; a POSIX ACL by owner, then a named user, then every group ' +
  'entry the account matches, capped by `MASK`, then `OTHER`; an entry whose ' +
  'tag is not one of those makes the answer null. Reading means reading file ' +
  'data and writing means writing it, each weighed on its own; permission to ' +
  'traverse or list the directory is not weighed. The machine-level rules ' +
  'under `smb` and `nfs` are NOT weighed, since an account says nothing about ' +
  'which machine it connects from. Over NFS the answer is for a request ' +
  'arriving with this account\'s uid and the groups TrueNAS lists for it; a ' +
  'mapping that replaces them makes it null, naming the account to ask about ' +
  'instead, and so does root, whose requests root squashing decides. ' +
  SHARE_ACCESS_LIMITS;

export const shareAccess: ReadOnlyTool = {
  name: 'share_access',
  description:
    'Who can reach one share, and with what rights. Names the share by its SMB ' +
    'share name, or — since an NFS export has no name — by the path it ' +
    'exports; either string is accepted for either protocol, and `protocol` ' +
    'restricts the search to one of them. A string matching NO share is an ' +
    'error naming it, never an empty result: a share that does not exist and a ' +
    'share nobody can reach are opposite answers. A string matching MORE THAN ' +
    'one share is also an error, listing what it matched — one path can be ' +
    'shared over both protocols at once and the two grant access differently, ' +
    'so there is no single answer to give. Name an `account` to also be told ' +
    'whether THAT ACCOUNT can read and write the share, with its group ' +
    'memberships taken into account and the entry that decided named; an ' +
    'account the system does not list is an error. Only accounts the system ' +
    'itself holds are searched, not directory-service ones. ' +
    SHARE_ACCESS_LIMITS,
  resultGuidance: SHARE_ACCESS_RESULT_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      share: {
        type: 'string',
        description:
          'The SMB share name, or the exported path, of the share to report on, ' +
          'e.g. "media" or "/mnt/tank/backups".',
      },
      protocol: {
        type: 'string',
        enum: ['SMB', 'NFS'],
        description:
          'Only consider shares of this protocol. Omitted, both are searched, ' +
          'and a string matching one of each is an error rather than a guess.',
      },
      account: {
        type: 'string',
        description:
          'The username of one account on the system, e.g. "alice". Given, the ' +
          'result carries an `account` section saying whether that account can ' +
          'read and write this share, and why.',
      },
    },
    required: ['share'],
  },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }, args) {
    const selector = parseSelector(args);
    // Both protocols are read even when one is asked for, to keep one path
    // through the matching below.
    const attempts = await Promise.all([
      attempt('SMB', () => smbTargets(system)),
      attempt('NFS', () => nfsTargets(system)),
    ]);
    const matches: AccessTarget[] = [];
    const failures: Failure[] = [];
    for (const attempted of attempts) {
      for (const target of attempted.rows) {
        if (selects(selector, target.share)) matches.push(target);
      }
      if (
        attempted.failure !== null &&
        (selector.protocol === null || selector.protocol === attempted.failure.protocol)
      ) {
        failures.push(attempted.failure);
      }
    }
    if (matches.length === 0) throw noMatch(selector, failures);
    if (matches.length > 1) throw ambiguous(selector, matches);
    const target = matches[0];
    const [{ acl, error }, shareAcl, accountRead] = await Promise.all([
      readAcl(system, target.share.path),
      readShareAcl(system, target.share),
      selector.account === null ? null : readAccount(system, selector.account),
    ]);
    const account =
      accountRead === null
        ? null
        : accountAccess(
            {
              protocol: target.share.protocol,
              enabled: target.share.enabled,
              readOnly: target.readOnly,
              nfs: target.nfs,
              shareAcl: shareAcl.entries,
              shareAclError: shareAcl.error,
              acl,
              aclError: error,
            },
            accountRead,
          );
    return {
      protocol: target.share.protocol,
      id: target.share.id,
      name: target.share.name,
      path: target.share.path,
      enabled: target.share.enabled,
      read_only: target.readOnly,
      smb: target.smb,
      nfs: target.nfs,
      share_acl: shareAcl.entries,
      share_acl_error: shareAcl.error,
      acl,
      acl_error: error,
      account,
      // Reported even with a match: a second match could be in an unread list.
      failures,
    };
  },
};

/**
 * `share_set_enabled`. One tool over both protocols because the two updates are
 * the same `(id, { enabled })` call. `protocol` is required: SMB and NFS ids are
 * separate tables, so id 3 names a different share under each.
 *
 * That `Role.Sharing` (TrueNAS `SHARING_ADMIN`) grants both update methods is
 * read from the middleware's role definitions, unconfirmed on a live system.
 */

interface ShareSwitchKind {
  protocol: Protocol;
  noun: string;
  readMethod: 'sharing.smb.query' | 'sharing.nfs.query';
  updateMethod: 'sharing.smb.update' | 'sharing.nfs.update';
  /**
   * The raw query answer. {@link rowWithId} checks the id on the response, since
   * a dropped filter returns every row. The filter is inline per protocol because
   * a hoisted `const` widens out of the filter tuple.
   */
  read(ctx: ToolContext, id: number): Promise<unknown>;
  update(ctx: ToolContext, id: number, enabled: boolean): Promise<unknown>;
  identify(row: Record<string, unknown>): string;
  connectedClients: string;
}

function labelled(name: string, value: string | null): string {
  return `${name} ${value === null ? NONE_REPORTED : `"${value}"`}`;
}

/** An SMB share as a plan names it, so an approver can recognise it. */
function identifySmbShare(row: Record<string, unknown>): string {
  return `${labelled('name', textOrNull(row['name']))}, ${labelled('path', textOrNull(row['path']))}`;
}

const SMB_CONNECTED_CLIENTS =
  'Disabling it cuts off every client connected to it now. SMB sessions are NOT read here, so ' +
  'whether anyone is connected is NOT established; `smb_clients` lists them.';

/** An unreadable alias list is stated as unreported, never as none. */
function aliasesPhrase(value: unknown): string {
  const aliases = strictTextList(value);
  if (aliases === null) return `aliases ${NONE_REPORTED}`;
  if (aliases.length === 0) return 'no aliases';
  return `aliases ${aliases.map((alias) => `"${alias}"`).join(', ')}`;
}

/** An NFS export has no name, so a plan names it by path and aliases. */
function identifyNfsExport(row: Record<string, unknown>): string {
  return `${labelled('path', textOrNull(row['path']))}, ${aliasesPhrase(row['aliases'])}`;
}

const NFS_CONNECTED_CLIENTS =
  'Disabling it cuts off every client that has it mounted now; `nfs_clients` reports the ' +
  "clients connected to this system's NFS server.";

const SHARE_SWITCH_KINDS: readonly ShareSwitchKind[] = [
  {
    protocol: 'SMB',
    noun: 'SMB share',
    readMethod: 'sharing.smb.query',
    updateMethod: 'sharing.smb.update',
    read: (ctx, id) =>
      firstValueFrom(ctx.system.client.api.query('sharing.smb.query', [['id', '=', id]])),
    update: (ctx, id, enabled) =>
      firstValueFrom(ctx.system.client.api.call('sharing.smb.update', [id, { enabled }])),
    identify: identifySmbShare,
    connectedClients: SMB_CONNECTED_CLIENTS,
  },
  {
    protocol: 'NFS',
    noun: 'NFS export',
    readMethod: 'sharing.nfs.query',
    updateMethod: 'sharing.nfs.update',
    read: (ctx, id) =>
      firstValueFrom(ctx.system.client.api.query('sharing.nfs.query', [['id', '=', id]])),
    update: (ctx, id, enabled) =>
      firstValueFrom(ctx.system.client.api.call('sharing.nfs.update', [id, { enabled }])),
    identify: identifyNfsExport,
    connectedClients: NFS_CONNECTED_CLIENTS,
  },
];

function parseShareSwitch(args: Record<string, unknown>): {
  kind: ShareSwitchKind;
  id: number;
  enabled: boolean;
} {
  const protocol = args['protocol'];
  const kind = SHARE_SWITCH_KINDS.find((one) => one.protocol === protocol);
  if (kind === undefined) {
    throw new Error('"protocol" is required and must be "SMB" or "NFS"');
  }
  // Strict: a coerced `"false"` would switch the share ON.
  const id = requiredId(args['id']);
  const enabled = args['enabled'];
  if (typeof enabled !== 'boolean') {
    throw new Error('"enabled" is required and must be a boolean');
  }
  return { kind, id, enabled };
}

function lockedSentence(row: Record<string, unknown>): string {
  return booleanOrNull(row['locked']) === true
    ? ' THE DATASET IT SHARES IS LOCKED, so it serves nothing until that dataset is unlocked, ' +
        'whichever way it is switched.'
    : '';
}

export const shareSetEnabled: MutatingTool = {
  name: 'share_set_enabled',
  description:
    'Turns one SMB share or one NFS export on this TrueNAS system on or off, ' +
    'and changes nothing else about it. Two-phase: called without a ' +
    'confirmation_token it returns a plan for user approval; called with one it ' +
    'switches the share. THE SHARE IS NAMED BY `protocol` AND `id` TOGETHER, ' +
    'AND `id` ALONE IS NEVER ENOUGH: SMB shares and NFS exports are separate ' +
    'tables, so id 3 can name a different share under each. Both come from ' +
    '`shares_list`, which reports `protocol` and `id` on every share. ' +
    '`enabled` is the state to move the share to, true or false, and is ' +
    'required: there is no toggle, because a toggle acts on a state read after ' +
    'the plan was approved. ONLY THE `enabled` FIELD IS SENT. The path, name, ' +
    'access rules and every other setting are left exactly as they are; this ' +
    'tool cannot change them, cannot create or delete a share, and does not ' +
    'start or stop the SMB or NFS service, which `service_control` does. iSCSI ' +
    'targets and NVMe-oF subsystems are not shares in this sense and are not ' +
    'covered. THE PLAN NAMES THE SHARE IN HUMAN TERMS — an SMB share by its ' +
    'name and path, an NFS export, which has no name, by its path and aliases — ' +
    'beside the protocol and the id, so that what is approved is recognisable. ' +
    'DISABLING A SHARE CUTS OFF THE CLIENTS CONNECTED TO IT NOW, and the plan ' +
    'says so: for NFS, `nfs_clients` reports who is connected; for SMB, ' +
    '`smb_clients` does, and the plan says it did not read them rather than ' +
    'implying nobody is connected. PLANNING AGAINST AN id NO SHARE OF THAT ' +
    'PROTOCOL HAS FAILS, naming the id, the protocol searched and `shares_list` ' +
    '— so an approved plan is always a plan about a share that existed when it ' +
    'was made, and a failure here is very often the wrong `protocol` rather ' +
    'than a missing share. SWITCHING A SHARE TO THE STATE IT IS ALREADY IN IS ' +
    'NOT AN ERROR, and the result says which of the two happened. ' +
    '`requested_enabled` is what was asked for. `previously_enabled` is the ' +
    "share's state as read immediately before the call. `resulting_enabled` is " +
    'the state read back off the response the update itself answered with, ' +
    'which is the updated share. `changed` is true where those two disagree and ' +
    'false where they are the same, WHICH IS TWO OUTCOMES AND NOT ONE: either ' +
    'the share was already in the requested state, or the call did not apply ' +
    'and left it in the other one. `confirmed` is what tells those two apart, ' +
    'and `changed` must not be read without it. ALL THREE OF ' +
    '`previously_enabled`, `resulting_enabled` AND `changed` ARE NULL WHERE THE ' +
    'STATE BEHIND THEM COULD NOT BE ESTABLISHED, WHICH IS NOT "NOTHING ' +
    'CHANGED", and `changed` is null whenever either of the other two is. ' +
    '`confirmed` is whether `resulting_enabled` is what was requested: true is ' +
    'the system reporting back the state that was asked for, FALSE IS THE ' +
    'SYSTEM REPORTING THE OTHER STATE AND IS NOT A SUCCESS — the call did not ' +
    'reject and the share is not in the requested state — and null is a ' +
    'response that stated no `enabled` this tool could read, under which ' +
    'nothing here establishes what the share is now set to. `lookup` says what ' +
    'the read before the call did: `FOUND` is a read that named this share, ' +
    '`NOT_FOUND` a read that completed and listed no share of that protocol ' +
    'with that id (it was deleted between the plan and the confirmation), and ' +
    '`UNREADABLE` a read that failed, with `lookup_error` naming why. IT HAS ' +
    'THREE VALUES AND `previously_enabled` HAS FOUR CAUSES FOR ITS NULL: the ' +
    'two above, and ALSO `FOUND` where the share stated no `enabled` this tool ' +
    'could read as a boolean. So `lookup` alone does not tell them apart, and ' +
    '`FOUND` beside a null `previously_enabled` is that fourth case. THE UPDATE ' +
    'IS ATTEMPTED IN ALL THREE CASES, because what runs must be what was ' +
    'approved. `locked` is read off the same response: true is a share whose ' +
    'dataset is locked by encryption, WHICH SERVES NOTHING EVEN WHEN ENABLED ' +
    'until the dataset is unlocked, so `resulting_enabled: true` beside it is ' +
    'not a share anyone can reach; false is the system reporting it unlocked; ' +
    'null is a response that stated neither, which is not evidence that it is ' +
    'unlocked. This tool is the exact inverse of itself with `enabled` flipped.',
  inputSchema: {
    type: 'object',
    properties: {
      protocol: {
        type: 'string',
        enum: SHARE_SWITCH_KINDS.map((kind) => kind.protocol),
        description:
          'Which protocol the id names a share of, as `shares_list` reports it. ' +
          'Required: an SMB share and an NFS export can carry the same id.',
      },
      id: {
        type: 'integer',
        description:
          "The share's `id` as `shares_list` reports it, on the system being " +
          'targeted. It is unique only within its protocol.',
      },
      enabled: {
        type: 'boolean',
        description:
          'The state to move the share to: true switches it on, false switches ' +
          'it off. Required — this is not a toggle.',
      },
    },
    required: ['protocol', 'id', 'enabled'],
  },
  requiredRole: Role.Sharing,
  mutating: true,
  destructiveness: 'reversible',
  // An id means a different share on every system.
  singleSystem: true,
  normalizeArgs(rawArgs) {
    const { kind, id, enabled } = parseShareSwitch(rawArgs);
    return { protocol: kind.protocol, id, enabled };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const { kind, id, enabled } = parseShareSwitch(rawArgs);
    const row = rowWithId(await kind.read(ctx, id), id);
    if (row === null) {
      throw new Error(
        `No ${kind.noun} with id ${id} on this system — the protocol searched was ` +
          `"${kind.protocol}", and the ids this tool takes come from \`shares_list\``,
      );
    }
    const current = booleanOrNull(row['enabled']);
    // A share already read as disabled has nobody connected to cut off.
    const cutsOff = !enabled && current !== false ? ` ${kind.connectedClients}` : '';
    return [
      readStep(kind.readMethod, kind.noun, id),
      {
        method: kind.updateMethod,
        params: [id, { enabled }],
        description:
          `${enabled ? 'Enable' : 'Disable'} the ${kind.noun} with ${kind.identify(row)} ` +
          `(id ${id}). Only the enabled flag is sent. ${switchSentence(current, enabled)}` +
          `${cutsOff}${lockedSentence(row)}`,
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const { kind, id, enabled } = parseShareSwitch(rawArgs);
    // Kept so `locked` is read off the same response as the outcome.
    let updated: unknown = null;
    const outcome = await switchOutcome(
      () => kind.read(ctx, id),
      async () => (updated = await kind.update(ctx, id, enabled)),
      id,
      enabled,
    );
    return {
      protocol: kind.protocol,
      id,
      requested_enabled: enabled,
      ...outcome,
      locked: booleanOrNull(recordOrNull(updated)?.['locked']),
    };
  },
};

/**
 * `smb_share_create` and `smb_share_update`: two tools because their plans
 * tell the caller different things. Only `DEFAULT_SHARE` is created; the other
 * presets each change behaviour and need their own account. `options` and
 * `audit` are refused by name, not dropped.
 *
 * The path is matched against dataset mountpoints, never parsed: `/mnt/<pool>`
 * is a convention. Whether creating a share changes the dataset's ACL is not
 * established, so the plan only says this tool asks for no change.
 *
 * That `Role.Sharing` grants the SMB create/update and the create's service
 * calls is unconfirmed; a refused service call is data, not a failed create.
 * The service half is in `smb-share-service.ts`.
 */

/** A `type`, not an `interface`, so it can be handed to {@link agreement} as a record. */
type SmbShareFields = {
  name?: string;
  path?: string;
  comment?: string;
  readonly?: boolean;
  browsable?: boolean;
  enabled?: boolean;
};

const SMB_SHARE_FIELDS = ['name', 'path', 'comment', 'readonly', 'browsable', 'enabled'] as const;

const DEFAULT_SHARE = 'DEFAULT_SHARE' as const;

const OPTIONS_REFUSED =
  "the share's preset options and its audit settings are out of this tool's scope";

/**
 * Mountpoints are compared as strings, so `..` or empty segments are refused
 * (not normalised): what is sent is what was compared.
 */
function plainPath(path: unknown): string {
  return plainPathArg(path, 'path', '/mnt/tank/projects');
}

/** Exactly what is sent and what the plan states; strict types, no coercion. */
function parseSmbFields(args: Record<string, unknown>): SmbShareFields {
  const fields: SmbShareFields = {};
  const name = args['name'];
  if (name !== undefined) {
    if (textOrNull(name) === null) throw new Error('"name" must be a non-empty string');
    fields.name = name as string;
  }
  const path = args['path'];
  if (path !== undefined) {
    if (path === 'EXTERNAL') {
      throw new Error(
        '"path" may not be "EXTERNAL": that is the EXTERNAL_SHARE preset, which this tool does not create',
      );
    }
    fields.path = plainPath(path);
  }
  const comment = args['comment'];
  if (comment !== undefined) {
    // An empty comment is allowed: it is how an update clears one.
    if (typeof comment !== 'string') throw new Error('"comment" must be a string');
    fields.comment = comment;
  }
  for (const key of ['readonly', 'browsable', 'enabled'] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') throw new Error(`"${key}" must be a boolean`);
    fields[key] = value;
  }
  return fields;
}

type SmbCreate = SmbShareFields & { name: string; path: string };

/** The most accounts one plan weighs, since each is two reads. */
const MAX_INTENDED_ACCOUNTS = 20;

/** The accounts the plan weighs; never sent. */
function parseIntendedAccounts(value: unknown): string[] | null {
  if (value === undefined) return null;
  const message = `"accounts" must be a list of 1 to ${MAX_INTENDED_ACCOUNTS} distinct usernames`;
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_INTENDED_ACCOUNTS) {
    throw new Error(message);
  }
  if (!value.every((name) => textOrNull(name) !== null) || new Set(value).size !== value.length) {
    throw new Error(message);
  }
  return value as string[];
}

function parseStartService(value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof value !== 'boolean') throw new Error('"start_service" must be a boolean');
  return value;
}

function parseSmbCreateArgs(args: Record<string, unknown>): {
  fields: SmbCreate;
  accounts: string[] | null;
  startService: boolean;
} {
  const fields = parseSmbCreate(args);
  return {
    fields,
    accounts: parseIntendedAccounts(args['accounts']),
    startService: parseStartService(args['start_service']),
  };
}

function parseSmbCreate(args: Record<string, unknown>): SmbCreate {
  refuseArgs(args, ['options', 'audit'], OPTIONS_REFUSED);
  const purpose = args['purpose'];
  if (purpose !== undefined && purpose !== DEFAULT_SHARE) {
    throw new Error(
      `"purpose" may only be "${DEFAULT_SHARE}": each other preset changes how the share behaves, and this tool creates none of them`,
    );
  }
  if (args['name'] === undefined) throw new Error('"name" is required');
  if (args['path'] === undefined) throw new Error('"path" is required');
  return parseSmbFields(args) as SmbCreate;
}

interface SmbUpdate {
  id: number;
  fields: SmbShareFields;
}

function parseSmbUpdate(args: Record<string, unknown>): SmbUpdate {
  refuseArgs(args, ['options', 'audit'], OPTIONS_REFUSED);
  refuseArgs(args, ['purpose'], "this tool leaves an existing share's purpose as it is");
  const id = requiredId(args['id']);
  const fields = parseSmbFields(args);
  if (Object.keys(fields).length === 0) {
    throw new Error(`Nothing to change: pass at least one of ${SMB_SHARE_FIELDS.join(', ')}`);
  }
  return { id, fields };
}

function sentValue(value: string | boolean | null): string {
  return value === null ? NONE_REPORTED : JSON.stringify(value);
}

/**
 * `comment` keeps `""` rather than nulling it as `shares_list` does: an update
 * clears a comment by sending `""`, and must be able to confirm that.
 */
interface SmbShareRow {
  id: number | null;
  name: string | null;
  path: string | null;
  purpose: string | null;
  enabled: boolean | null;
  comment: string | null;
  readonly: boolean | null;
  browsable: boolean | null;
  locked: boolean | null;
}

function smbShareRow(row: Record<string, unknown>): SmbShareRow {
  const comment = row['comment'];
  return {
    id: numberOrNull(row['id']),
    name: textOrNull(row['name']),
    path: textOrNull(row['path']),
    purpose: textOrNull(row['purpose']),
    enabled: booleanOrNull(row['enabled']),
    comment: typeof comment === 'string' ? comment : null,
    readonly: booleanOrNull(row['readonly']),
    browsable: booleanOrNull(row['browsable']),
    locked: booleanOrNull(row['locked']),
  };
}

function comparableOf(row: SmbShareRow, fields: SmbShareFields): Record<string, string | boolean | null> {
  return Object.fromEntries(Object.keys(fields).map((key) => [key, row[key as keyof SmbShareFields]]));
}

interface PathOwner {
  dataset: string;
  mountpoint: string;
  /** False where the path is a directory inside the dataset. */
  exact: boolean;
  /** Dataset rows whose id or mountpoint could not be read, and so were not compared. */
  unreadable: number;
}

function trimmedPath(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  return trimmed.length === 0 ? '/' : trimmed;
}

/**
 * The dataset whose mountpoint is the path, or the deepest one it lies inside.
 * `retrieve_children` makes the middleware list every dataset as its own row.
 * An unreadable row is counted, since it could be the deeper owner.
 */
async function datasetOfPath(ctx: ToolContext, path: string): Promise<PathOwner> {
  let rows: unknown;
  try {
    rows = await firstValueFrom(
      ctx.system.client.api.query('pool.dataset.query', [], {
        extra: { retrieve_children: true, properties: [] },
      }),
    );
  } catch (reason) {
    throw new Error(
      `Which dataset path "${path}" belongs to could not be read (pool.dataset.query failed: ` +
        `${errorText(reason)}), so no share over it is planned`,
    );
  }
  if (!Array.isArray(rows)) {
    throw new Error(
      `Which dataset path "${path}" belongs to could not be read (pool.dataset.query did not ` +
        'answer with a list), so no share over it is planned',
    );
  }
  const wanted = trimmedPath(path);
  let owner: Omit<PathOwner, 'unreadable'> | null = null;
  let unreadable = 0;
  for (const row of rows) {
    const held = recordOrNull(row);
    const dataset = textOrNull(held?.['id']);
    if (dataset === null) {
      unreadable += 1;
      continue;
    }
    // A volume, `none` or `legacy` is no directory. A filesystem with a null
    // mountpoint (plausibly a locked dataset) is counted as unread.
    const mountpoint = textOrNull(held?.['mountpoint']);
    if (mountpoint === null) {
      if (textOrNull(held?.['type']) !== 'VOLUME') unreadable += 1;
      continue;
    }
    if (!mountpoint.startsWith('/')) continue;
    const mount = trimmedPath(mountpoint);
    const exact = wanted === mount;
    if (!exact && !wanted.startsWith(mount === '/' ? '/' : `${mount}/`)) continue;
    if (owner === null || mount.length > owner.mountpoint.length) {
      owner = { dataset, mountpoint: mount, exact };
    }
  }
  if (owner === null) {
    throw new Error(
      `Path "${path}" is not the mountpoint of any dataset this system lists, and not inside one — ` +
        `\`storage_list_datasets\` reports each dataset's mountpoint` +
        (unreadable > 0 ? `; ${plural(unreadable, 'dataset')} could not be read, and so could not be compared` : ''),
    );
  }
  return { ...owner, unreadable };
}

function pathSentence(path: string, owner: PathOwner): string {
  const where = owner.exact
    ? `Path "${path}" is the mountpoint of dataset "${owner.dataset}".`
    : `Path "${path}" is a directory inside dataset "${owner.dataset}", which is mounted at ` +
      `"${owner.mountpoint}" — not that dataset's own mountpoint, which TrueNAS allows; whether ` +
      'the directory exists is not checked here.';
  const unread =
    owner.unreadable > 0
      ? ` ${plural(owner.unreadable, 'dataset')} could not be read, so the path may belong to one ` +
        'of them rather than to the dataset named.'
      : '';
  return `${where}${unread}`;
}

/**
 * SMB shares already answering to a name, ignoring case as Windows clients do.
 * Whether the middleware refuses a clash is unconfirmed, so it is named, not
 * refused. Plan-time only; a failed read is stated, and an unnamed share is
 * counted. `exceptId` is the share an update renames.
 */
async function nameClashSentence(ctx: ToolContext, name: string, exceptId: number | null): Promise<string> {
  let rows: unknown;
  try {
    rows = await firstValueFrom(ctx.system.client.api.query('sharing.smb.query'));
  } catch (reason) {
    return (
      ' Whether another SMB share already has this name could not be read ' +
      `(sharing.smb.query failed: ${errorText(reason)}).`
    );
  }
  if (!Array.isArray(rows)) {
    return (
      ' Whether another SMB share already has this name could not be read ' +
      '(sharing.smb.query did not answer with a list).'
    );
  }
  const folded = name.toLowerCase();
  const clashes: string[] = [];
  let unnamed = 0;
  for (const row of rows) {
    const share = smbShareRow(recordOrNull(row) ?? {});
    if (exceptId !== null && share.id === exceptId) continue;
    if (share.name === null) {
      unnamed += 1;
    } else if (share.name.toLowerCase() === folded) {
      clashes.push(`"${share.name}" (id ${share.id ?? NONE_REPORTED}, ${labelled('path', share.path)})`);
    }
  }
  const unread =
    unnamed > 0 ? ` ${plural(unnamed, 'other SMB share')} reported no name this tool could read.` : '';
  if (clashes.length === 0) {
    return ` No other SMB share on this system has this name in any letter case.${unread}`;
  }
  return (
    ` ${plural(clashes.length, 'other SMB share')} already ${clashes.length === 1 ? 'has' : 'have'} ` +
    `this name, ignoring letter case: ${clashes.join('; ')}. Windows clients do not tell share ` +
    `names apart by case, and whether the system refuses this one is (unconfirmed).${unread}`
  );
}

/**
 * The middleware's share pre-check, plan-time only. What it validates is
 * unconfirmed. A missing method is stated; any other rejection fails the plan,
 * since a wrong refusal costs a retry and a wrong pass reaches approval.
 */
async function precheckSentence(ctx: ToolContext, name: string, accounts: string[] | null): Promise<string> {
  try {
    await firstValueFrom(ctx.system.client.api.call('sharing.smb.share_precheck', [{ name }]));
  } catch (reason) {
    if (isMissingMethod(reason)) {
      return (
        " The system's own SMB share pre-check (sharing.smb.share_precheck) could not be " +
        'called — this system has no such method — so it was not run.'
      );
    }
    const plain = await noSmbUserText(ctx, reason, accounts);
    throw new Error(
      plain === null
        ? `The system's SMB share pre-check refused this share: ${errorText(reason)}`
        : `The system's SMB share pre-check refused this share. ${plain}`,
    );
  }
  return (
    " The system's own SMB share pre-check (sharing.smb.share_precheck) accepted it; what that " +
    'check covers is (unconfirmed).'
  );
}

/**
 * A plain-words refusal for want of an SMB user, or null to pass the system's
 * wording through. Both must hold: the refusal names an SMB user (wording
 * unconfirmed), and every row read is definitely not a local SMB account, so a
 * directory-joined system's other refusals are not reworded. Points at the web
 * UI, since no tool here sets a password or turns SMB on.
 */
async function noSmbUserText(
  ctx: ToolContext,
  reason: unknown,
  accounts: string[] | null,
): Promise<string | null> {
  if (!/\bSMB users?\b/i.test(errorText(reason))) return null;
  let rows: unknown;
  try {
    rows = await firstValueFrom(
      ctx.system.client.api.query('user.query', [
        ['smb', '=', true],
        ['local', '=', true],
      ]),
    );
  } catch {
    return null;
  }
  if (!Array.isArray(rows)) return null;
  const notSmbUser = (row: unknown) => {
    const held = recordOrNull(row);
    return held !== null && (held['smb'] === false || held['local'] === false);
  };
  if (!(rows as unknown[]).every(notSmbUser)) return null;
  const steps = (accounts ?? [null]).map((account) => webUiSentence(smbAccessStep(account)));
  return (
    'The refusal names an SMB user, and this system lists no local account with SMB access yet: ' +
    'TrueNAS is understood to refuse an SMB share until one exists, unless the system is joined ' +
    "to a directory service (unconfirmed). A person sets an account's password and turns on its SMB access " +
    'first — no tool in this catalog sets a password, and `user_create` and `user_update` cannot ' +
    `turn SMB access on — and then the share is planned again. ${steps.join(' ')} The system said: ${errorText(reason)}`
  );
}

function admissionPhrase(username: string, access: AccountAccess): string {
  const { read, write } = access;
  const why = (reasons: string[]) => reasons.join('; ');
  if (read.allowed === false) return `"${username}" WILL NOT BE ADMITTED: ${why(read.reasons)}`;
  if (read.allowed === null) {
    return `"${username}": whether the share admits it could not be established (${why(read.reasons)})`;
  }
  const writing =
    write.allowed === true
      ? 'and to write'
      : write.allowed === false
        ? `but NOT to write: ${why(write.reasons)}`
        : `and whether it may write could not be established (${why(write.reasons)})`;
  return `"${username}" is admitted to read (${why(read.reasons)}), ${writing}`;
}

/**
 * Plan-time only, so not a step; a failed read leaves that account
 * unestablished. An unlisted account is stated as not weighed, not refused: it
 * may be a directory-service account, which `readAccount` does not search.
 */
async function intendedAccountsSentence(
  ctx: ToolContext,
  fields: SmbCreate,
  accounts: string[] | null,
): Promise<string> {
  if (accounts === null) return '';
  const [{ acl, error }, reads] = await Promise.all([
    readAcl(ctx.system, fields.path),
    Promise.all(
      accounts.map((name) =>
        readAccount(ctx.system, name).catch((reason: unknown) => ({
          username: name,
          error: `${errorText(reason)}, so it was not weighed`,
        })),
      ),
    ),
  ]);
  const share = { enabled: fields.enabled ?? null, readOnly: fields.readonly ?? null, acl, aclError: error };
  const answers = reads.map((read) => plannedSmbAccess(share, read));
  const refused = answers.filter((answer) => answer.read.allowed === false);
  const switchedOn =
    fields.enabled === undefined
      ? ' They are for the share switched on: `enabled` was not sent, and whether the system ' +
        'creates it switched on is its default, which is not read here.'
      : '';
  return (
    ` Of the ${plural(accounts.length, 'account')} this share is meant for, ` +
    `${refused.length === 0 ? 'none is' : `${refused.length} ${refused.length === 1 ? 'is' : 'are'}`} ` +
    `known to be refused: ${accounts.map((name, index) => admissionPhrase(name, answers[index])).join('; ')}.` +
    `${switchedOn} ` +
    "Each is weighed through the account's own SMB access and lock and the filesystem ACL on the " +
    'path, as `share_access` weighs them. The share-level ACL is NOT weighed, because the share ' +
    "does not exist yet; a new share's is understood to allow everyone (unconfirmed), and " +
    '`share_access` with `account` weighs it once the share exists.'
  );
}

function exposureSentence(path: string): string {
  return (
    ` Path "${path}" becomes reachable over SMB by whoever the dataset's ACL admits, within ` +
    "the share's own settings; `share_access` reports who that is once the share exists. This " +
    "tool does not ask for any change to the dataset's ACL or permissions; whether the " +
    'system changes them on its own is (unconfirmed).'
  );
}

function defaultsSentence(fields: SmbShareFields): string {
  const unsent = (['comment', 'readonly', 'browsable', 'enabled'] as const).filter(
    (key) => fields[key] === undefined,
  );
  if (unsent.length === 0) return '';
  return (
    ` Not sent, and so left to the system's defaults, which are not read here: ` +
    `${unsent.join(', ')}.`
  );
}

const SMB_CREATE_GUIDANCE =
  '`requested` is exactly what was sent, `purpose` included. `share` is the ' +
  'created share read back off the response the create itself answered with — ' +
  'never copied from the request — or null where that response was not a ' +
  'record. Its fields are `id`, which is what `smb_share_update` and ' +
  '`share_set_enabled` take; `name`; `path`; `purpose`; `enabled`; `comment`, ' +
  'which is `""` where the share has none; `readonly`; `browsable`; and ' +
  '`locked`, true where the dataset is locked by encryption and the share ' +
  'serves nothing until it is unlocked. Each is null where the response stated ' +
  'no value this tool could read. `confirmed` is whether `share` holds every ' +
  'value sent: true is the system reporting back what was asked for; FALSE IS ' +
  'NOT A SUCCESS — the call did not reject and at least one value was stored as ' +
  'something else, compared exactly as spelled; and null is a response in which ' +
  'some value sent could not be read back and none read back as different. A ' +
  'null `share` means nothing here establishes that a share was created, and is ' +
  'not evidence that none was — `shares_list` shows what the system now holds. ' +
  SMB_SERVICE_GUIDANCE +
  ' `addresses` is where a computer opens the new share, built from `share`\'s name: ' +
  '`windows`, `url` and `by_name`, and all three are null where `share` is. ' +
  SHARE_ADDRESS_GUIDANCE;

export const smbShareCreate: MutatingTool = {
  name: 'smb_share_create',
  description:
    'Creates one SMB share on this TrueNAS system, over a path that belongs to ' +
    'one of its datasets. Two-phase: called without a confirmation_token it ' +
    'returns a plan for user approval; called with one it creates the share. ' +
    '`name` and `path` are required; `comment`, `readonly`, `browsable` and ' +
    '`enabled` are optional, and the system decides any that are not passed. ' +
    "THE SHARE IS CREATED WITH THE `DEFAULT_SHARE` PURPOSE AND NO OTHER: `purpose` " +
    'accepts that value alone, and `options` and `audit` are refused. `path` ' +
    "must be a dataset's mountpoint or a directory inside one, and the plan names " +
    'which dataset and which of the two; a path that is neither fails the plan, ' +
    'naming it, and `EXTERNAL` is refused. That check is made when the plan is ' +
    'made and not again. THE PLAN NAMES EVERY SMB SHARE ALREADY ANSWERING TO THE ' +
    'NAME IN ANY LETTER CASE, and runs the system\'s own pre-check, ' +
    '`sharing.smb.share_precheck`, whose refusal fails the plan with its reason. ' +
    'Where the system refuses the share for want of an SMB user and lists no local ' +
    "account with SMB access, the error says so in plain words and that an account's " +
    'password and SMB access have to be set in the web UI first, naming the page and each account ' +
    'in `accounts`, and the plan names the same page for any of those accounts whose SMB access is ' +
    'off. NAME THE ACCOUNTS THE SHARE IS ' +
    'FOR in `accounts` and the plan says, for each, whether the share will admit ' +
    "it and, where it will not, why: the account's own SMB access and lock and " +
    'the filesystem ACL on the path are weighed, and the share-level ACL, which ' +
    'does not exist until the share does, is not. An account the system does not ' +
    'list, which may be a directory-service account, is named as not weighed. ' +
    'A SHARE IS AN EXPOSURE: the path becomes reachable over SMB by whoever the ' +
    "dataset's ACL admits, and `share_access` reports who that is. This tool does " +
    "not ask for any change to the dataset's ACL or permissions, and whether the " +
    'system changes them on its own when a share is created is (unconfirmed). ' +
    'A SHARE IS ONLY REACHABLE WHILE THE SMB SERVICE (`cifs`) RUNS. The plan ' +
    'reads whether it is running and set to start at boot and states both, ' +
    'unknown where they could not be read. By default the create is followed by ' +
    'two more steps approved with it: starting the service and setting it to ' +
    'start at every boot, the calls `service_control` and ' +
    '`service_set_start_on_boot` make. They are sent whatever the service read ' +
    'as, and their failure does not undo the share. `start_service: false` ' +
    'leaves the service alone, and the plan then says whether anyone can ' +
    'connect. Whether a `Sharing` credential may start a service is ' +
    '(unconfirmed); a refusal is reported in the result. ' +
    '`destructiveness` is `reversible`, but NO TOOL IN THIS CATALOG DELETES AN SMB ' +
    'SHARE: undoing this means switching it off with `share_set_enabled`, or ' +
    'deleting it outside this catalog.',
  resultGuidance: SMB_CREATE_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description: 'The share name SMB clients connect to, e.g. "projects".',
      },
      path: {
        type: 'string',
        description:
          "The absolute path to share: a dataset's mountpoint, as `storage_list_datasets` " +
          'reports it, or a directory inside one.',
      },
      comment: { type: 'string', description: 'Optional; a description of the share.' },
      readonly: { type: 'boolean', description: 'Optional; true serves the share read-only.' },
      browsable: {
        type: 'boolean',
        description: 'Optional; whether clients browsing the server see the share listed.',
      },
      enabled: { type: 'boolean', description: 'Optional; whether the share is created switched on.' },
      purpose: {
        type: 'string',
        enum: [DEFAULT_SHARE],
        description: `Optional, and only "${DEFAULT_SHARE}", which is what is sent either way.`,
      },
      accounts: {
        type: 'array',
        items: { type: 'string' },
        minItems: 1,
        maxItems: MAX_INTENDED_ACCOUNTS,
        description:
          'Optional; the usernames of the accounts this share is meant for, e.g. ["alice"]. ' +
          'Not sent: the plan says which of them the share will not admit, and why.',
      },
      start_service: {
        type: 'boolean',
        description:
          'Optional, default true: start the SMB service and set it to start at boot after ' +
          'creating the share. false leaves the service as it is, for shares staged before ' +
          'SMB is turned on.',
      },
    },
    required: ['name', 'path'],
  },
  requiredRole: Role.Sharing,
  mutating: true,
  destructiveness: 'reversible',
  normalizeArgs(rawArgs) {
    const { fields, accounts, startService } = parseSmbCreateArgs(rawArgs);
    return {
      ...fields,
      ...(accounts === null ? {} : { accounts }),
      ...(startService ? {} : { start_service: false }),
    };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const { fields, accounts, startService } = parseSmbCreateArgs(rawArgs);
    const owner = await datasetOfPath(ctx, fields.path);
    const clash = await nameClashSentence(ctx, fields.name, null);
    const precheck = await precheckSentence(ctx, fields.name, accounts);
    const intended = await intendedAccountsSentence(ctx, fields, accounts);
    const service = await smbServicePlan(ctx, startService);
    return [
      {
        method: 'sharing.smb.create',
        params: [{ purpose: DEFAULT_SHARE, ...fields }],
        description:
          `Create an SMB share with purpose "${DEFAULT_SHARE}", ` +
          `${Object.entries(fields)
            .map(([key, value]) => `${key} ${sentValue(value as string | boolean)}`)
            .join(', ')}. ${pathSentence(fields.path, owner)}${exposureSentence(fields.path)}` +
          `${defaultsSentence(fields)}${clash}${precheck}${intended}${service.sentence}`,
        summary: `Share ${fields.path} over SMB as "${fields.name}"`,
        ...optionalCaution(service.caution),
        kind: 'change',
      },
      ...service.steps,
      nameReadStep('SMB'),
    ];
  },
  async execute(ctx, rawArgs) {
    const { fields, accounts, startService } = parseSmbCreateArgs(rawArgs);
    // The path check is plan-time only; a dataset gone since is the
    // middleware's to refuse.
    const requested = { purpose: DEFAULT_SHARE, ...fields };
    let created: unknown;
    try {
      created = await firstValueFrom(ctx.system.client.api.call('sharing.smb.create', [requested]));
    } catch (reason) {
      // A system with no pre-check method refuses here instead.
      const plain = await noSmbUserText(ctx, reason, accounts);
      if (plain === null) throw reason;
      throw new Error(`The system refused to create the SMB share. ${plain}`);
    }
    const held = recordOrNull(created);
    const share = held === null ? null : smbShareRow(held);
    return {
      requested,
      share,
      confirmed:
        share === null
          ? null
          : agreement(requested, { purpose: share.purpose, ...comparableOf(share, fields) }),
      smb_service: await smbServiceAfterCreate(ctx, startService),
      // From the name read back, never the one requested.
      addresses: smbAddresses(share?.name ?? null, await shareHost(ctx.system), await netbiosName(ctx.system)),
    };
  },
};

function smbChangesText(fields: SmbShareFields, share: SmbShareRow): string {
  return Object.entries(fields)
    .map(
      ([key, value]) =>
        `${key} ${sentValue(value as string | boolean)} (now ${sentValue(share[key as keyof SmbShareFields])})`,
    )
    .join('; ');
}

function readSmbShare(ctx: ToolContext, id: number): Promise<unknown> {
  return firstValueFrom(ctx.system.client.api.query('sharing.smb.query', [['id', '=', id]]));
}

const SMB_UPDATE_GUIDANCE =
  '`requested` is exactly what was sent. `previous` is the share as read ' +
  'immediately before the call, and `resulting` is the share read back off the ' +
  'response the update itself answered with — never copied from the request. ' +
  'Both carry the fields `smb_share_create` reports, `comment` being `""` where ' +
  'the share has none; `previous` is null where that read failed or listed no ' +
  'such share, and `resulting` is null where the response was not a record. ' +
  '`changes` names each field that was SENT, as `requested`, `before` (off ' +
  '`previous`) and `after` (off `resulting`), and `before` or `after` is null ' +
  'wherever the reading behind it is. `lookup` says what the read did: `FOUND`, ' +
  '`NOT_FOUND` (deleted between the plan and the confirmation), or `UNREADABLE` ' +
  'with `lookup_error` naming why; THE UPDATE IS ATTEMPTED IN ALL THREE CASES, ' +
  'because what runs must be what was approved. `changed` is true where ' +
  '`before` and `after` differ in one of the sent fields and false where they ' +
  'agree in all, WHICH IS TWO OUTCOMES AND NOT ONE: the share already held those ' +
  'values, or the call did not apply. `confirmed` is what tells those apart, and ' +
  '`changed` must not be read without it. `confirmed` is whether `resulting` ' +
  'holds every value sent: true is the system reporting back what was asked ' +
  'for; FALSE IS NOT A SUCCESS — the call did not reject and at least one value ' +
  'was stored as something else, compared exactly as spelled; null is a ' +
  'response in which some value sent could not be read back and none read back ' +
  'as different. Both are null wherever a reading they need is missing.';

export const smbShareUpdate: MutatingTool = {
  name: 'smb_share_update',
  description:
    "Changes one existing SMB share's basic settings on this TrueNAS system: its " +
    '`name`, `path`, `comment`, `readonly`, `browsable` or `enabled`. ' +
    'Two-phase: called without a confirmation_token it returns a plan for user ' +
    'approval; called with one it sends the change. `id` is the SMB share\'s id ' +
    'as `shares_list` reports it for protocol `SMB`; PLANNING AGAINST AN id NO SMB ' +
    'SHARE HAS FAILS, naming it — an NFS export\'s id is a different table and is ' +
    'never taken here. ONLY THE FIELDS PASSED ARE SENT, and at least one is ' +
    "required. The share's purpose is left as it is: `purpose`, `options` and " +
    '`audit` are refused. A new `path` is checked as `smb_share_create` checks one ' +
    "— a dataset's mountpoint or a directory inside one, never `EXTERNAL` — and " +
    'the plan names its dataset; a new `name` is compared with every other SMB ' +
    'share ignoring letter case. THE PLAN STATES EACH VALUE SENT BESIDE THE ONE ' +
    'THE SHARE HOLDS NOW, so the call that undoes it is in the plan. Changing ' +
    '`path` exposes the new path over SMB to whoever its dataset\'s ACL admits, ' +
    'and this tool does not ask for any change to an ACL; changing `name` means ' +
    'clients connecting by the old name no longer find the share; `enabled: ' +
    'false` cuts off whoever is connected, which this tool does not read and ' +
    '`smb_clients` lists. SENDING A SHARE A VALUE IT ALREADY HOLDS IS NOT AN ERROR. This ' +
    'tool cannot create or delete a share; `smb_share_create` creates one, and ' +
    '`share_set_enabled` switches one on or off alone.',
  resultGuidance: SMB_UPDATE_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      id: {
        type: 'integer',
        description:
          "The SMB share's `id`, as `shares_list` reports it for protocol `SMB` on the " +
          'system being targeted. An NFS export with the same id is a different share.',
      },
      name: { type: 'string', description: 'A new share name, non-empty.' },
      path: {
        type: 'string',
        description: "A new absolute path: a dataset's mountpoint, or a directory inside one.",
      },
      comment: { type: 'string', description: 'A new description; "" clears it.' },
      readonly: { type: 'boolean', description: 'true serves the share read-only.' },
      browsable: {
        type: 'boolean',
        description: 'Whether clients browsing the server see the share listed.',
      },
      enabled: { type: 'boolean', description: 'true switches the share on, false off.' },
    },
    required: ['id'],
  },
  requiredRole: Role.Sharing,
  mutating: true,
  // The plan states each field's current value, so the change can be sent back.
  destructiveness: 'reversible',
  singleSystem: true,
  normalizeArgs(rawArgs) {
    const { id, fields } = parseSmbUpdate(rawArgs);
    return { id, ...fields };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const { id, fields } = parseSmbUpdate(rawArgs);
    const row = rowWithId(await readSmbShare(ctx, id), id);
    if (row === null) {
      throw new Error(
        `No SMB share with id ${id} on this system — ids come from \`shares_list\`, where an ` +
          'SMB share and an NFS export can carry the same id',
      );
    }
    const share = smbShareRow(row);
    const notes: string[] = [];
    if (fields.name !== undefined && fields.name !== share.name) {
      notes.push(
        ` Clients that connect by the name ${sentValue(share.name)} will no longer find the share under it.` +
          (await nameClashSentence(ctx, fields.name, id)),
      );
    }
    if (fields.path !== undefined && fields.path !== share.path) {
      const owner = await datasetOfPath(ctx, fields.path);
      notes.push(
        ` This stops sharing ${sentValue(share.path)}. ${pathSentence(fields.path, owner)}` +
          exposureSentence(fields.path),
      );
    }
    if (fields.enabled === false && share.enabled !== false) {
      notes.push(` ${SMB_CONNECTED_CLIENTS}`);
    }
    const already =
      agreement(fields, comparableOf(share, fields)) === true
        ? ' The share already holds every value this sends, which is not an error.'
        : '';
    return [
      readStep('sharing.smb.query', 'SMB share', id),
      {
        method: 'sharing.smb.update',
        params: [id, fields],
        description:
          `Change the SMB share with ${identifySmbShare(row)} (id ${id}): ` +
          `${smbChangesText(fields, share)}. Only these fields are sent.${notes.join('')}${already}`,
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const { id, fields } = parseSmbUpdate(rawArgs);
    let previous: SmbShareRow | null = null;
    let lookupError: string | null = null;
    try {
      const row = rowWithId(await readSmbShare(ctx, id), id);
      previous = row === null ? null : smbShareRow(row);
    } catch (reason) {
      lookupError = errorText(reason);
    }
    // Sent whatever the read said: the token cannot bind what the read found.
    const requested = fields;
    const updated: unknown = await firstValueFrom(
      ctx.system.client.api.call('sharing.smb.update', [id, requested]),
    );
    const held = recordOrNull(updated);
    const resulting = held === null ? null : smbShareRow(held);
    const before = previous === null ? null : comparableOf(previous, fields);
    const after = resulting === null ? null : comparableOf(resulting, fields);
    const changes = Object.fromEntries(
      Object.entries(requested).map(([key, value]) => [
        key,
        { requested: value, before: before?.[key] ?? null, after: after?.[key] ?? null },
      ]),
    );
    // `changed` compares the two readings, never the request.
    const same = before === null || after === null ? null : agreement(before, after);
    return {
      id,
      requested,
      lookup: lookupError !== null ? 'UNREADABLE' : previous === null ? 'NOT_FOUND' : 'FOUND',
      lookup_error: lookupError,
      previous,
      resulting,
      changes,
      changed: same === null ? null : !same,
      confirmed: after === null ? null : agreement(requested, after),
    };
  },
};

/**
 * `nfs_share_create` and `nfs_share_update`. Who may mount the export and the
 * identity mapping are stated in words: two empty lists mean ANY client, which
 * reads as nobody, and `maproot_user: root` turns root squashing off.
 * `aliases` and `expose_snapshots` are refused by name. Overlapping exports
 * are named, not refused: whether the middleware refuses them is unconfirmed.
 * That `Role.Sharing` grants the NFS create/update is unconfirmed.
 */

const NFS_SECURITY = ['SYS', 'KRB5', 'KRB5I', 'KRB5P'] as const;
type NfsSecurity = (typeof NFS_SECURITY)[number];

/** A mapping field sent as null clears that mapping. */
type NfsShareFields = {
  path?: string;
  comment?: string;
  networks?: string[];
  hosts?: string[];
  ro?: boolean;
  maproot_user?: string | null;
  maproot_group?: string | null;
  mapall_user?: string | null;
  mapall_group?: string | null;
  security?: NfsSecurity[];
  enabled?: boolean;
};

const NFS_SHARE_FIELDS = [
  'path',
  'comment',
  'networks',
  'hosts',
  'ro',
  'maproot_user',
  'maproot_group',
  'mapall_user',
  'mapall_group',
  'security',
  'enabled',
] as const;

const NFS_MAP_FIELDS = ['maproot_user', 'maproot_group', 'mapall_user', 'mapall_group'] as const;
type NfsMapField = (typeof NFS_MAP_FIELDS)[number];

function isMapField(key: string): key is NfsMapField {
  return (NFS_MAP_FIELDS as readonly string[]).includes(key);
}

const NFS_REFUSED = "an export's aliases and its snapshot directory are out of this tool's scope";

function nameList(key: string, value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string' && entry.length > 0)) {
    throw new Error(`"${key}" must be a list of non-empty strings`);
  }
  return value as string[];
}

/** Exactly what is sent and what the plan states; strict types, no coercion. */
function parseNfsFields(args: Record<string, unknown>): NfsShareFields {
  const fields: NfsShareFields = {};
  if (args['path'] !== undefined) fields.path = plainPath(args['path']);
  const comment = args['comment'];
  if (comment !== undefined) {
    // An empty comment is allowed: it is how an update clears one.
    if (typeof comment !== 'string') throw new Error('"comment" must be a string');
    fields.comment = comment;
  }
  if (args['networks'] !== undefined) fields.networks = nameList('networks', args['networks']);
  if (args['hosts'] !== undefined) fields.hosts = nameList('hosts', args['hosts']);
  const ro = args['ro'];
  if (ro !== undefined) {
    if (typeof ro !== 'boolean') throw new Error('"ro" must be a boolean');
    fields.ro = ro;
  }
  for (const key of NFS_MAP_FIELDS) {
    const value = args[key];
    if (value === undefined) continue;
    // Null clears a mapping; an empty name is refused, not read as null.
    if (value !== null && textOrNull(value) === null) {
      throw new Error(`"${key}" must be a non-empty name, or null for no mapping`);
    }
    fields[key] = value as string | null;
  }
  const security = args['security'];
  if (security !== undefined) {
    if (
      !Array.isArray(security) ||
      !security.every((flavour) => (NFS_SECURITY as readonly unknown[]).includes(flavour))
    ) {
      throw new Error(`"security" must be a list of ${NFS_SECURITY.join(', ')}`);
    }
    fields.security = security as NfsSecurity[];
  }
  const enabled = args['enabled'];
  if (enabled !== undefined) {
    if (typeof enabled !== 'boolean') throw new Error('"enabled" must be a boolean');
    fields.enabled = enabled;
  }
  return fields;
}

type NfsCreate = NfsShareFields & { path: string };

function parseNfsCreate(args: Record<string, unknown>): NfsCreate {
  refuseArgs(args, ['aliases', 'expose_snapshots'], NFS_REFUSED);
  if (args['path'] === undefined) throw new Error('"path" is required');
  return parseNfsFields(args) as NfsCreate;
}

interface NfsUpdate {
  id: number;
  fields: NfsShareFields;
}

function parseNfsUpdate(args: Record<string, unknown>): NfsUpdate {
  refuseArgs(args, ['aliases', 'expose_snapshots'], NFS_REFUSED);
  const id = requiredId(args['id']);
  const fields = parseNfsFields(args);
  if (Object.keys(fields).length === 0) {
    throw new Error(`Nothing to change: pass at least one of ${NFS_SHARE_FIELDS.join(', ')}`);
  }
  return { id, fields };
}

/** A mapping field is null both where none is set and where it was unreadable. */
interface NfsShareRow {
  id: number | null;
  path: string | null;
  comment: string | null;
  networks: string[] | null;
  hosts: string[] | null;
  ro: boolean | null;
  maproot_user: string | null;
  maproot_group: string | null;
  mapall_user: string | null;
  mapall_group: string | null;
  security: string[] | null;
  enabled: boolean | null;
  locked: boolean | null;
}

function nfsShareRow(row: Record<string, unknown>): NfsShareRow {
  const comment = row['comment'];
  return {
    id: numberOrNull(row['id']),
    path: textOrNull(row['path']),
    comment: typeof comment === 'string' ? comment : null,
    networks: restrictionList(row['networks']),
    hosts: restrictionList(row['hosts']),
    ro: booleanOrNull(row['ro']),
    maproot_user: textOrNull(row['maproot_user']),
    maproot_group: textOrNull(row['maproot_group']),
    mapall_user: textOrNull(row['mapall_user']),
    mapall_group: textOrNull(row['mapall_group']),
    security: strictTextList(row['security']),
    enabled: booleanOrNull(row['enabled']),
    locked: booleanOrNull(row['locked']),
  };
}

/**
 * A mapping as compared: the name, `''` for none (the system may send null or
 * `''`), or null where unreadable, so a sent null clear can be confirmed.
 */
function storedMapping(value: unknown): string | null {
  if (value === null || value === '') return '';
  return typeof value === 'string' ? value : null;
}

/** A list compares by its JSON spelling, since {@link agreement} takes scalars. */
function nfsComparable(
  raw: Record<string, unknown>,
  keys: readonly string[],
): Record<string, string | number | boolean | null> {
  const row = nfsShareRow(raw);
  return Object.fromEntries(
    keys.map((key) => {
      if (isMapField(key)) return [key, storedMapping(raw[key])];
      const value = row[key as keyof NfsShareRow];
      return [key, Array.isArray(value) ? JSON.stringify(value) : value];
    }),
  );
}

function nfsSent(fields: NfsShareFields): Record<string, string | boolean | null> {
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [
      key,
      value === null ? '' : Array.isArray(value) ? JSON.stringify(value) : (value as string | boolean),
    ]),
  );
}

function storedValue(raw: Record<string, unknown>, key: string): string {
  if (isMapField(key)) {
    const mapping = storedMapping(raw[key]);
    return mapping === '' ? 'null' : mapping === null ? NONE_REPORTED : JSON.stringify(mapping);
  }
  const value = nfsShareRow(raw)[key as keyof NfsShareRow];
  return value === null ? NONE_REPORTED : JSON.stringify(value);
}

/**
 * Two empty lists are stated as unrestricted, since an empty list reads as
 * nobody. `assumed`: a create did not send a list, so the default applies.
 */
function accessSentence(networks: string[] | null, hosts: string[] | null, assumed: boolean): string {
  if (networks === null || hosts === null) {
    return (
      " Which clients may mount it is not established: the export's current `networks` or " +
      '`hosts` could not be read, and an unread list is not evidence of either answer.'
    );
  }
  const defaulted = assumed
    ? ' A list not sent is created empty as far as this tool knows, which is (unconfirmed).'
    : '';
  if (networks.length === 0 && hosts.length === 0) {
    return (
      ' NEITHER `networks` NOR `hosts` RESTRICTS IT, SO ANY CLIENT THAT CAN REACH THIS SYSTEM MAY ' +
      'MOUNT IT: an empty list means unrestricted, not nobody — the NFS convention and how ' +
      `TrueNAS presents it, (unconfirmed) from the API's own types.${defaulted}`
    );
  }
  const listed = (list: string[]) => (list.length === 0 ? 'none' : list.map((entry) => `"${entry}"`).join(', '));
  return ` Only clients these name may mount it — networks ${listed(networks)}; hosts ${listed(hosts)}.${defaulted}`;
}

/** Empty where no mapping is set and none was unreadable. */
function mappingSentence(map: Record<NfsMapField, string | null>): string {
  const named = (key: NfsMapField) => map[key] !== null && map[key] !== '';
  const identity = (user: NfsMapField, group: NfsMapField) =>
    [named(user) ? `user "${map[user]}"` : null, named(group) ? `group "${map[group]}"` : null]
      .filter((part) => part !== null)
      .join(' and ');
  const parts: string[] = [];
  if (named('mapall_user') || named('mapall_group')) {
    parts.push(
      `EVERY REQUEST over this export, from any client user including root, is treated as ` +
        `${identity('mapall_user', 'mapall_group')}` +
        `${map.mapall_user === 'root' ? ', so every client user acts as root on this system here' : ''}.`,
    );
  }
  if (map.maproot_user === 'root') {
    parts.push(
      'Root on a client stays root on this system for this export' +
        `${named('maproot_group') ? `, with group "${map.maproot_group}"` : ''}: ROOT SQUASHING IS OFF.`,
    );
  } else if (named('maproot_user') || named('maproot_group')) {
    parts.push(`Requests from root on a client are treated as ${identity('maproot_user', 'maproot_group')}.`);
  }
  const unread = NFS_MAP_FIELDS.filter((key) => map[key] === null);
  if (unread.length > 0) {
    parts.push(`The current ${unread.join(', ')} could not be read, so the mapping stated here may be incomplete.`);
  }
  return parts.length === 0 ? '' : ` ${parts.join(' ')}`;
}

/**
 * Exports covering the path, a parent or a child. Plan-time only; a failed read
 * is stated, and an export with an unreadable path is counted. `exceptId` is
 * the export an update moves.
 */
async function overlapSentence(ctx: ToolContext, path: string, exceptId: number | null): Promise<string> {
  let rows: unknown;
  try {
    rows = await firstValueFrom(ctx.system.client.api.query('sharing.nfs.query'));
  } catch (reason) {
    return (
      ' Whether another NFS export already covers this path could not be read ' +
      `(sharing.nfs.query failed: ${errorText(reason)}).`
    );
  }
  if (!Array.isArray(rows)) {
    return (
      ' Whether another NFS export already covers this path could not be read ' +
      '(sharing.nfs.query did not answer with a list).'
    );
  }
  const overlaps: string[] = [];
  let unread = 0;
  for (const row of rows) {
    const held = recordOrNull(row);
    const id = numberOrNull(held?.['id']);
    if (exceptId !== null && id === exceptId) continue;
    const other = textOrNull(held?.['path']);
    if (other === null || !other.startsWith('/')) {
      unread += 1;
      continue;
    }
    const mount = trimmedPath(other);
    const relation =
      mount === path
        ? 'the same path'
        : path.startsWith(mount === '/' ? '/' : `${mount}/`)
          ? 'a parent of this path'
          : mount.startsWith(`${path}/`)
            ? 'inside this path'
            : null;
    if (relation !== null) overlaps.push(`id ${id ?? NONE_REPORTED}, "${other}" (${relation})`);
  }
  const unreadText =
    unread > 0 ? ` ${plural(unread, 'other NFS export')} reported no path this tool could compare.` : '';
  if (overlaps.length === 0) {
    return ` No other NFS export on this system exports this path, a parent of it or a directory inside it.${unreadText}`;
  }
  return (
    ` ${plural(overlaps.length, 'other NFS export')} already ${overlaps.length === 1 ? 'covers' : 'cover'} ` +
    `an overlapping path: ${overlaps.join('; ')}. Whether the system refuses an overlapping export is ` +
    `(unconfirmed).${unreadText}`
  );
}

/** Precedes the access sentence, which then describes the export once switched on. */
function disabledSentence(enabled: boolean | null): string {
  return enabled === false
    ? ' THE EXPORT WILL BE DISABLED, so no client can mount it until it is switched on; who may ' +
        'mount it is stated below for when it is.'
    : '';
}

function nfsExposureSentence(path: string, enabled: boolean | null): string {
  const when = enabled === false ? ', once the export is switched on,' : '';
  return (
    ` Path "${path}" becomes mountable over NFS${when} by the clients stated here, and what each request ` +
    "may then do is decided by the dataset's ACL, after any mapping; `share_access` reports both " +
    "once the export exists. This tool does not ask for any change to the dataset's ACL or " +
    'permissions; whether the system changes them on its own is (unconfirmed).'
  );
}

function readNfsShare(ctx: ToolContext, id: number): Promise<unknown> {
  return firstValueFrom(ctx.system.client.api.query('sharing.nfs.query', [['id', '=', id]]));
}

const NFS_FIELD_SCHEMA = {
  comment: { type: 'string', description: 'A description of the export; "" clears it on update.' },
  networks: {
    type: 'array',
    items: { type: 'string' },
    description:
      'Networks, in CIDR form, whose clients may mount the export. Empty together with an empty ' +
      '`hosts` means ANY client may.',
  },
  hosts: {
    type: 'array',
    items: { type: 'string' },
    description:
      'Host names or addresses that may mount the export. Empty together with an empty ' +
      '`networks` means ANY client may.',
  },
  ro: { type: 'boolean', description: 'true serves the export read-only.' },
  maproot_user: {
    oneOf: [{ type: 'string' }, { type: 'null' }],
    description: 'The user a client\'s root is treated as; "root" turns root squashing off. null for none.',
  },
  maproot_group: {
    oneOf: [{ type: 'string' }, { type: 'null' }],
    description: "The group a client's root is treated as. null for none.",
  },
  mapall_user: {
    oneOf: [{ type: 'string' }, { type: 'null' }],
    description: 'The user EVERY request is treated as, root included. null for none.',
  },
  mapall_group: {
    oneOf: [{ type: 'string' }, { type: 'null' }],
    description: 'The group every request is treated as. null for none.',
  },
  security: {
    type: 'array',
    items: { type: 'string', enum: [...NFS_SECURITY] },
    description: 'The security flavours the export accepts.',
  },
  enabled: { type: 'boolean', description: 'Whether the export is switched on.' },
} as const;

const NFS_ROW_FIELDS =
  '`id`, which is what `nfs_share_update` and `share_set_enabled` take; `path`; ' +
  '`comment`, `""` where the export has none; `networks` and `hosts`, where TWO EMPTY ' +
  'LISTS MEAN ANY CLIENT MAY MOUNT IT, NOT NOBODY, and null is a list this tool could ' +
  'not read whole, which is not evidence of either; `ro`; `maproot_user`, ' +
  '`maproot_group`, `mapall_user` and `mapall_group`, each null where no such mapping ' +
  'is set AND where its value could not be read; `security`; `enabled`; and `locked`, ' +
  'true where the dataset is locked by encryption and the export serves nothing until ' +
  'it is unlocked. Every other field is null where the response stated no value this ' +
  'tool could read.';

const NFS_CREATE_GUIDANCE =
  '`requested` is exactly what was sent. `share` is the created export read back off ' +
  'the response the create itself answered with — never copied from the request — or ' +
  `null where that response was not a record. Its fields are ${NFS_ROW_FIELDS} ` +
  '`confirmed` is whether `share` holds every value sent: true is the system reporting ' +
  'back what was asked for; FALSE IS NOT A SUCCESS — the call did not reject and at ' +
  'least one value was stored as something else, a list compared exactly as spelled ' +
  'and in order; and null is a response in which some value sent could not be read ' +
  'back and none read back as different. A null `share` means nothing here establishes ' +
  'that an export was created, and is not evidence that none was — `shares_list` shows ' +
  'what the system now holds. `addresses` is where a computer mounts the new export, built ' +
  "from `share`'s path: `address` and `by_name`, both null where `share` is. " +
  SHARE_ADDRESS_GUIDANCE;

export const nfsShareCreate: MutatingTool = {
  name: 'nfs_share_create',
  description:
    'Creates one NFS export on this TrueNAS system, of a path that belongs to one of ' +
    'its datasets. Two-phase: called without a confirmation_token it returns a plan for ' +
    'user approval; called with one it creates the export. `path` is required; ' +
    '`comment`, `networks`, `hosts`, `ro`, the four mapping fields, `security` and ' +
    '`enabled` are optional, and the system decides any that are not passed. `aliases` ' +
    "and `expose_snapshots` are refused. `path` must be a dataset's mountpoint or a " +
    'directory inside one, and the plan names which dataset and which of the two; a ' +
    'path that is neither fails the plan, naming it. That check is made when the plan is ' +
    'made and not again. THE PLAN SAYS IN WORDS WHICH CLIENTS MAY MOUNT THE EXPORT — an ' +
    'empty `networks` beside an empty `hosts` is ANY CLIENT THAT CAN REACH THE SYSTEM, ' +
    'not nobody — AND WHAT IDENTITY MAPPING APPLIES: `maproot_user` "root" turns root ' +
    'squashing off, and `mapall_user` replaces the identity of every request. THE PLAN ' +
    'NAMES EVERY EXPORT ALREADY COVERING THE SAME PATH, A PARENT OF IT OR A DIRECTORY ' +
    'INSIDE IT; whether the system refuses an overlap is (unconfirmed). AN EXPORT IS AN ' +
    "EXPOSURE: what a mounting client may do is decided by the dataset's ACL after any " +
    'mapping, and `share_access` reports both. This tool does not ask for any change to ' +
    "the dataset's ACL or permissions, and whether the system changes them on its own is " +
    '(unconfirmed). It does not start the NFS service, which `service_control` does. ' +
    '`destructiveness` is `reversible`, but NO TOOL IN THIS CATALOG DELETES AN NFS ' +
    'EXPORT: undoing this means switching it off with `share_set_enabled`, or deleting it ' +
    'outside this catalog.',
  resultGuidance: NFS_CREATE_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description:
          "The absolute path to export: a dataset's mountpoint, as `storage_list_datasets` " +
          'reports it, or a directory inside one.',
      },
      ...NFS_FIELD_SCHEMA,
    },
    required: ['path'],
  },
  requiredRole: Role.Sharing,
  mutating: true,
  destructiveness: 'reversible',
  normalizeArgs(rawArgs) {
    return parseNfsCreate(rawArgs);
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const fields = parseNfsCreate(rawArgs);
    const owner = await datasetOfPath(ctx, fields.path);
    const overlap = await overlapSentence(ctx, fields.path, null);
    // A mapping not sent is a mapping this create does not set.
    const map = Object.fromEntries(NFS_MAP_FIELDS.map((key) => [key, fields[key] ?? ''])) as Record<
      NfsMapField,
      string
    >;
    const unsent = NFS_SHARE_FIELDS.filter((key) => key !== 'path' && fields[key] === undefined);
    const defaults =
      unsent.length === 0
        ? ''
        : ` Not sent, and so left to the system's defaults, which are not read here: ${unsent.join(', ')}.`;
    return [
      {
        method: 'sharing.nfs.create',
        params: [fields],
        description:
          `Create an NFS export, ${Object.entries(fields)
            .map(([key, value]) => `${key} ${JSON.stringify(value)}`)
            .join(', ')}. ${pathSentence(fields.path, owner)}${overlap}` +
          disabledSentence(fields.enabled ?? null) +
          accessSentence(
            fields.networks ?? [],
            fields.hosts ?? [],
            fields.networks === undefined || fields.hosts === undefined,
          ) +
          `${mappingSentence(map)}${nfsExposureSentence(fields.path, fields.enabled ?? null)}${defaults}`,
      },
      nameReadStep('NFS'),
    ];
  },
  async execute(ctx, rawArgs) {
    const fields = parseNfsCreate(rawArgs);
    const created: unknown = await firstValueFrom(
      ctx.system.client.api.call('sharing.nfs.create', [fields]),
    );
    const held = recordOrNull(created);
    const share = held === null ? null : nfsShareRow(held);
    return {
      requested: fields,
      share,
      confirmed: held === null ? null : agreement(nfsSent(fields), nfsComparable(held, Object.keys(fields))),
      // From the path read back, never the one requested.
      addresses: nfsAddresses(share?.path ?? null, await shareHost(ctx.system), await systemHostname(ctx.system)),
    };
  },
};

const NFS_UPDATE_GUIDANCE =
  '`requested` is exactly what was sent. `previous` is the export as read immediately ' +
  'before the call, and `resulting` is the export read back off the response the update ' +
  'itself answered with — never copied from the request. Both carry the fields ' +
  '`nfs_share_create` reports; `previous` is null where that read failed or listed no ' +
  'such export, and `resulting` is null where the response was not a record. `changes` ' +
  'names each field that was SENT, as `requested`, `before` (off `previous`) and `after` ' +
  '(off `resulting`), and `before` or `after` is null wherever the reading behind it is — ' +
  'or, for a mapping field, where no mapping is set. `lookup` says what the read did: ' +
  '`FOUND`, `NOT_FOUND` (deleted between the plan and the confirmation), or `UNREADABLE` ' +
  'with `lookup_error` naming why; THE UPDATE IS ATTEMPTED IN ALL THREE CASES, because ' +
  'what runs must be what was approved. `changed` is true where the export before and ' +
  'after differ in one of the sent fields and false where they agree in all, WHICH IS ' +
  'TWO OUTCOMES AND NOT ONE: the export already held those values, or the call did not ' +
  'apply. `confirmed` is what tells those apart, and `changed` must not be read without ' +
  'it. `confirmed` is whether `resulting` holds every value sent: true is the system ' +
  'reporting back what was asked for; FALSE IS NOT A SUCCESS — the call did not reject ' +
  'and at least one value was stored as something else, a list compared exactly as ' +
  'spelled and in order; null is a response in which some value sent could not be read ' +
  'back and none read back as different. Both are null wherever a reading they need is ' +
  'missing.';

export const nfsShareUpdate: MutatingTool = {
  name: 'nfs_share_update',
  description:
    "Changes one existing NFS export's settings on this TrueNAS system: its `path`, " +
    '`comment`, `networks`, `hosts`, `ro`, the four mapping fields, `security` or ' +
    '`enabled`. Two-phase: called without a confirmation_token it returns a plan for user ' +
    "approval; called with one it sends the change. `id` is the export's id as " +
    '`shares_list` reports it for protocol `NFS`; PLANNING AGAINST AN id NO NFS EXPORT ' +
    "HAS FAILS, naming it — an SMB share's id is a different table and is never taken " +
    'here. ONLY THE FIELDS PASSED ARE SENT, and at least one is required; a mapping field ' +
    'passed as null clears that mapping. `aliases` and `expose_snapshots` are refused. A ' +
    "new `path` is checked as `nfs_share_create` checks one — a dataset's mountpoint or a " +
    'directory inside one — and the plan names its dataset and every other export ' +
    'covering an overlapping path. THE PLAN STATES EACH VALUE SENT BESIDE THE ONE THE ' +
    'EXPORT HOLDS NOW, so the call that undoes it is in the plan, AND SAYS IN WORDS WHICH ' +
    'CLIENTS MAY MOUNT THE EXPORT AFTERWARDS — an empty `networks` beside an empty ' +
    '`hosts` is ANY CLIENT, not nobody — AND WHAT IDENTITY MAPPING WILL APPLY. Changing ' +
    '`path` means clients mounting the old path no longer find it; `enabled: false` cuts ' +
    'off every client with it mounted, which `nfs_clients` reports. SENDING AN EXPORT A ' +
    'VALUE IT ALREADY HOLDS IS NOT AN ERROR. This tool cannot create or delete an export; ' +
    '`nfs_share_create` creates one, and `share_set_enabled` switches one on or off alone.',
  resultGuidance: NFS_UPDATE_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      id: {
        type: 'integer',
        description:
          "The NFS export's `id`, as `shares_list` reports it for protocol `NFS` on the " +
          'system being targeted. An SMB share with the same id is a different share.',
      },
      path: {
        type: 'string',
        description: "A new absolute path: a dataset's mountpoint, or a directory inside one.",
      },
      ...NFS_FIELD_SCHEMA,
    },
    required: ['id'],
  },
  requiredRole: Role.Sharing,
  mutating: true,
  // The plan states each field's current value, so the change can be sent back.
  destructiveness: 'reversible',
  singleSystem: true,
  normalizeArgs(rawArgs) {
    const { id, fields } = parseNfsUpdate(rawArgs);
    return { id, ...fields };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const { id, fields } = parseNfsUpdate(rawArgs);
    const row = rowWithId(await readNfsShare(ctx, id), id);
    if (row === null) {
      throw new Error(
        `No NFS export with id ${id} on this system — ids come from \`shares_list\`, where an ` +
          'SMB share and an NFS export can carry the same id',
      );
    }
    const share = nfsShareRow(row);
    const enabled = fields.enabled ?? share.enabled;
    const notes: string[] = [];
    if (fields.path !== undefined && fields.path !== share.path) {
      const owner = await datasetOfPath(ctx, fields.path);
      notes.push(
        ` This stops exporting ${share.path === null ? NONE_REPORTED : `"${share.path}"`}, and ` +
          `clients that mount that path will no longer find it. ${pathSentence(fields.path, owner)}` +
          `${await overlapSentence(ctx, fields.path, id)}${nfsExposureSentence(fields.path, enabled)}`,
      );
    }
    notes.push(disabledSentence(enabled));
    notes.push(
      accessSentence(fields.networks ?? share.networks, fields.hosts ?? share.hosts, false),
    );
    const map = Object.fromEntries(
      NFS_MAP_FIELDS.map((key) => [
        key,
        fields[key] !== undefined ? (fields[key] ?? '') : storedMapping(row[key]),
      ]),
    ) as Record<NfsMapField, string | null>;
    notes.push(mappingSentence(map));
    if (fields.enabled === false && share.enabled !== false) {
      notes.push(` ${NFS_CONNECTED_CLIENTS}`);
    }
    const already =
      agreement(nfsSent(fields), nfsComparable(row, Object.keys(fields))) === true
        ? ' The export already holds every value this sends, which is not an error.'
        : '';
    const changes = Object.entries(fields)
      .map(([key, value]) => `${key} ${JSON.stringify(value)} (now ${storedValue(row, key)})`)
      .join('; ');
    return [
      readStep('sharing.nfs.query', 'NFS export', id),
      {
        method: 'sharing.nfs.update',
        params: [id, fields],
        description:
          `Change the NFS export with ${identifyNfsExport(row)} (id ${id}): ${changes}. ` +
          `Only these fields are sent.${notes.join('')}${already}`,
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const { id, fields } = parseNfsUpdate(rawArgs);
    let previous: Record<string, unknown> | null = null;
    let lookupError: string | null = null;
    try {
      previous = rowWithId(await readNfsShare(ctx, id), id);
    } catch (reason) {
      lookupError = errorText(reason);
    }
    // Sent whatever the read said: the token cannot bind what the read found.
    const updated: unknown = await firstValueFrom(
      ctx.system.client.api.call('sharing.nfs.update', [id, fields]),
    );
    const resulting = recordOrNull(updated);
    const keys = Object.keys(fields);
    const before = previous === null ? null : nfsShareRow(previous);
    const after = resulting === null ? null : nfsShareRow(resulting);
    const changes = Object.fromEntries(
      Object.entries(fields).map(([key, value]) => [
        key,
        {
          requested: value,
          before: before?.[key as keyof NfsShareRow] ?? null,
          after: after?.[key as keyof NfsShareRow] ?? null,
        },
      ]),
    );
    // `changed` compares the two readings, never the request.
    const same =
      previous === null || resulting === null
        ? null
        : agreement(nfsComparable(previous, keys), nfsComparable(resulting, keys));
    return {
      id,
      requested: fields,
      lookup: lookupError !== null ? 'UNREADABLE' : previous === null ? 'NOT_FOUND' : 'FOUND',
      lookup_error: lookupError,
      previous: before,
      resulting: after,
      changes,
      changed: same === null ? null : !same,
      confirmed: resulting === null ? null : agreement(nfsSent(fields), nfsComparable(resulting, keys)),
    };
  },
};
