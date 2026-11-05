import { firstValueFrom } from 'rxjs';
import type { SystemHandle } from '@/catalog/tool';
import {
  booleanOrNull,
  errorText,
  NO_REASON,
  numberOrNull,
  recordOrNull,
  textOrNull,
} from '@/tools/common';
import type { AccessEntry, Acl, NfsExport, ShareAclEntry } from '@/tools/shares';
import { smbAccessStep, webUiSentence } from '@/tools/web-ui';

/**
 * One account's read and write access to a share, weighed over the layers
 * `shares.ts` already read (no layer is read twice here).
 *
 * A right is allowed, refused or UNKNOWN, and UNKNOWN is never collapsed into
 * either: a caller told "no access" changes something, one told "access" tells
 * a person to connect. A refusing layer decides whatever the others could not
 * settle. Allowed is the weaker claim: no layer read here refuses it, but the
 * dataset's `readonly`, an encryption lock or a stopped service still could.
 */

type Right = 'read' | 'write';

const RIGHTS: readonly Right[] = ['read', 'write'];

interface AccountGroup {
  name: string | null;
  gid: number;
  sid: string | null;
}

interface Account {
  username: string;
  uid: number | null;
  sid: string | null;
  smb: boolean | null;
  locked: boolean | null;
  /** Primary first; null where the memberships could not be read. */
  groups: AccountGroup[] | null;
  groupsError: string | null;
}

/** A null reason is a layer that lets the right through silently. */
interface Finding {
  allowed: boolean | null;
  reason: string | null;
}

export interface RightAnswer {
  allowed: boolean | null;
  reasons: string[];
}

/** The `account` section of a `share_access` result. */
export interface AccountAccess {
  username: string;
  uid: number | null;
  groups: { name: string | null; gid: number }[] | null;
  access: 'NONE' | 'READ' | 'READ_WRITE' | 'WRITE_ONLY' | 'UNKNOWN';
  read: RightAnswer;
  write: RightAnswer;
}

export interface ShareLayers {
  protocol: 'SMB' | 'NFS';
  enabled: boolean | null;
  readOnly: boolean | null;
  nfs: NfsExport | null;
  shareAcl: ShareAclEntry[] | null;
  shareAclError: string | null;
  acl: Acl | null;
  aclError: string | null;
}

export type AccountRead = { account: Account } | { username: string; error: string };

const EVERYONE_SID = 'S-1-1-0';

const allow = (reason: string | null = null): Finding => ({ allowed: true, reason });
const refuse = (reason: string): Finding => ({ allowed: false, reason });
const unknown = (reason: string): Finding => ({ allowed: null, reason });

function and3(a: boolean | null, b: boolean | null): boolean | null {
  if (a === false || b === false) return false;
  return a === null || b === null ? null : true;
}

function isAccount(account: Account, uid: number | null): boolean | null {
  return account.uid === null || uid === null ? null : account.uid === uid;
}

function inGroup(account: Account, gid: number | null): boolean | null {
  if (account.groups === null || gid === null) return null;
  return account.groups.some((group) => group.gid === gid);
}

/** A list of record ids, whole or not at all: one short would drop a membership. */
function idList(value: unknown): number[] | null {
  if (!Array.isArray(value)) return null;
  const ids = value.map(numberOrNull);
  return ids.every((id) => id !== null) ? (ids as number[]) : null;
}

/**
 * Each id is found on the response, so a filter the middleware dropped cannot
 * attribute another group's gid to the account. One missing or unreadable group
 * nulls the whole membership: a list one short answers "not a member" for the
 * group that decides.
 */
async function readGroups(
  system: SystemHandle,
  ids: number[],
): Promise<{ groups: AccountGroup[] | null; error: string | null }> {
  let rows: unknown;
  try {
    rows = await firstValueFrom(system.client.api.query('group.query', [['id', 'in', ids]]));
  } catch (reason) {
    return { groups: null, error: `the account's groups could not be read: ${errorText(reason)}` };
  }
  const listed = Array.isArray(rows) ? (rows as unknown[]).map(recordOrNull) : [];
  const groups: AccountGroup[] = [];
  for (const id of ids) {
    const row = listed.find((candidate) => candidate !== null && candidate['id'] === id);
    const gid = numberOrNull(row?.['gid']);
    if (row === undefined || row === null || gid === null) {
      return { groups: null, error: `group record ${id}, which the account is in, could not be read` };
    }
    groups.push({ name: textOrNull(row['name']), gid, sid: textOrNull(row['sid']) });
  }
  return { groups, error: null };
}

/**
 * Directory-service accounts are not searched. A name the system does not list
 * throws, since "no such account" and "no access" are opposite answers; a failed
 * read does not, so the share's own layers are still returned. Groups are
 * resolved through `group.query` because an ACL names a gid, not a record id.
 */
export function readAccount(system: SystemHandle, username: string): Promise<AccountRead> {
  return readAccountWhere(system, ['username', '=', username], `named "${username}"`, username);
}

/** For `app_install`'s run-as user. */
export function readAccountByUid(system: SystemHandle, uid: number): Promise<AccountRead> {
  return readAccountWhere(system, ['uid', '=', uid], `with user ID ${uid}`, `user ID ${uid}`);
}

async function readAccountWhere(
  system: SystemHandle,
  filter: ['username', '=', string] | ['uid', '=', number],
  described: string,
  label: string,
): Promise<AccountRead> {
  let rows: unknown;
  try {
    rows = await firstValueFrom(system.client.api.query('user.query', [filter]));
  } catch (reason) {
    return { username: label, error: `the account could not be read: ${errorText(reason)}` };
  }
  const row = (Array.isArray(rows) ? (rows as unknown[]) : [])
    .map(recordOrNull)
    .find((candidate) => candidate !== null && candidate[filter[0]] === filter[2]);
  if (row === undefined || row === null) {
    throw new Error(
      `the system lists no account ${described} (accounts from a directory service ` +
        'are not searched)',
    );
  }
  const username = textOrNull(row['username']) ?? label;
  const primary = numberOrNull(recordOrNull(row['group'])?.['id']);
  const others = idList(row['groups']);
  const memberships =
    primary === null || others === null
      ? { groups: null, error: "the account's group memberships were not reported in a readable form" }
      : await readGroups(system, [primary, ...others.filter((id) => id !== primary)]);
  return {
    account: {
      username,
      uid: numberOrNull(row['uid']),
      sid: textOrNull(row['sid']),
      smb: booleanOrNull(row['smb']),
      locked: booleanOrNull(row['locked']),
      groups: memberships.groups,
      groupsError: memberships.error,
    },
  };
}

/**
 * Host rules are not weighed: they decide which machines may connect, and
 * nothing about an account says which machine it will connect from.
 */
function gates(layers: ShareLayers, account: Account): Record<Right, Finding[]> {
  const share = shareGates(layers);
  const both = [...share.both];
  if (layers.protocol === 'SMB') both.push(...smbAccountGates(account));
  if (layers.nfs !== null) both.push(...nfsMappingGates(layers.nfs, account));
  return { read: both, write: [...both, ...share.writeOnly] };
}

/** Independent of the account, so they still decide where it could not be read. */
function shareGates(layers: ShareLayers): { both: Finding[]; writeOnly: Finding[] } {
  const both: Finding[] = [];
  if (layers.enabled === false) both.push(refuse('the share is disabled (enabled false)'));
  if (layers.enabled === null) both.push(unreported('whether the share is enabled'));
  const writeOnly: Finding[] = [];
  if (layers.readOnly === true) writeOnly.push(refuse('the share is served read-only'));
  if (layers.readOnly === null) writeOnly.push(unreported('whether the share is read-only'));
  return { both, writeOnly };
}

function unreported(what: string): Finding {
  return unknown(`the system reported no value for ${what}`);
}

function smbAccountGates(account: Account): Finding[] {
  const found: Finding[] = [];
  const name = `account "${account.username}"`;
  if (account.smb === false) {
    // No tool turns SMB on, so the refusal names where a person does.
    const step = webUiSentence(smbAccessStep(account.username));
    found.push(refuse(`${name} is not allowed to use SMB (its smb flag is false). ${step}`));
  }
  if (account.smb === null) found.push(unreported(`whether ${name} may use SMB`));
  if (account.locked === true) found.push(refuse(`${name} is locked`));
  if (account.locked === null) found.push(unreported(`whether ${name} is locked`));
  return found;
}

/** The ACL then answers for the mapped account, which is not read here, so the answer names it. */
function nfsMappingGates(nfs: NfsExport, account: Account): Finding[] {
  const mapped = (field: string, value: string) =>
    unknown(
      `${field} maps every request to "${value}" before the ACL is consulted; ` +
        'ask about that account instead',
    );
  const found: Finding[] = [];
  if (nfs.mapall_user !== null) found.push(mapped('mapall_user', nfs.mapall_user));
  if (nfs.mapall_group !== null) found.push(mapped('mapall_group', nfs.mapall_group));
  // What root's requests arrive as is decided by the server's squashing; the
  // maproot fields alone do not settle it.
  const root = account.uid === null ? null : account.uid === 0;
  if (root !== false) {
    const squashed =
      "what root's requests arrive as over NFS depends on root squashing, which is not weighed here";
    found.push(
      unknown(
        root === null
          ? `${squashed}, and the account's uid could not be read to tell whether it is root`
          : `this account is root, and ${squashed}`,
      ),
    );
  }
  return found;
}

function shareEntryLabel(entry: ShareAclEntry, index: number): string {
  const who =
    entry.name ?? entry.sid ?? (entry.id === null ? 'an unnamed principal' : `id ${entry.id}`);
  const access = entry.access ?? 'unreadable';
  return `share ACL entry ${index + 1} (${who}: ${access} ${entry.permission ?? 'unreadable'})`;
}

function shareEntryMatches(entry: ShareAclEntry, account: Account): boolean | null {
  if (entry.kind === 'USER' && entry.id !== null) return isAccount(account, entry.id);
  if (entry.kind === 'GROUP' && entry.id !== null) return inGroup(account, entry.id);
  if (entry.sid === EVERYONE_SID) return true;
  if (entry.sid === null) return null;
  if (entry.sid === account.sid) return true;
  // A SID this account and its groups do not carry can still be a well-known
  // or domain group the account belongs to, which nothing here resolves.
  return account.groups?.some((group) => group.sid === entry.sid) ? true : null;
}

function shareEntryCovers(permission: string | null, right: Right): boolean | null {
  if (permission === 'FULL' || permission === 'CHANGE') return true;
  if (permission === 'READ') return right === 'read';
  return null;
}

/**
 * Walked in order as Samba's access check walks it: the first entry naming the
 * account and the right decides, and a principal no entry allows is refused. An
 * unplaceable entry counts only where it could have changed the answer.
 */
function shareAclFinding(layers: ShareLayers, account: Account, right: Right): Finding {
  if (layers.shareAcl === null) {
    return unknown(`the share-level ACL could not be read: ${layers.shareAclError ?? NO_REASON}`);
  }
  // Walked from the end, so each entry is weighed against what the entries
  // after it would answer were it not to apply.
  let finding = refuse(
    'no entry of the share-level ACL allows it to this account or to a group it is in',
  );
  for (let index = layers.shareAcl.length - 1; index >= 0; index -= 1) {
    const entry = layers.shareAcl[index];
    const applies = and3(shareEntryMatches(entry, account), shareEntryCovers(entry.permission, right));
    if (applies === false) continue;
    const label = shareEntryLabel(entry, index);
    const effect = shareEntryEffect(entry, label);
    finding = applies === true ? effect : eitherWay(effect, finding, label);
  }
  return finding;
}

function shareEntryEffect(entry: ShareAclEntry, label: string): Finding {
  if (entry.access === 'ALLOWED') return allow(`${label} allows it`);
  if (entry.access === 'DENIED') return refuse(`${label} denies it`);
  return unweighed(label, 'may decide it');
}

/** An entry that may or may not apply: the answer stands only where both outcomes agree. */
function eitherWay(effect: Finding, rest: Finding, label: string): Finding {
  if (effect.allowed !== null && effect.allowed === rest.allowed) return rest;
  if (effect.allowed === null) return unweighed(label, 'may decide it');
  return unweighed(label, effect.allowed ? 'may allow it' : 'may deny it');
}

function unweighed(label: string, could: string): Finding {
  return unknown(`${label} ${could}, and could not be weighed for this account`);
}

function aclEntryLabel(entry: AccessEntry, index: number, acl: Acl): string {
  const owner: Record<string, string | null> = {
    'owner@': acl.owner_user,
    USER_OBJ: acl.owner_user,
    'group@': acl.owner_group,
    GROUP_OBJ: acl.owner_group,
  };
  const tag = entry.tag ?? 'unreadable tag';
  const who = entry.name ?? (entry.id === null ? (owner[tag] ?? null) : `id ${entry.id}`);
  const grants =
    entry.permissions === null ? 'unreadable permissions' : entry.permissions.join(', ') || 'nothing';
  const principal = who === null ? tag : `${tag} ${who}`;
  const access = entry.access === null ? '' : `${entry.access} `;
  return `filesystem ACL entry ${index + 1} (${principal}: ${access}${grants})`;
}

const NFS4_READ = new Set(['READ_DATA', 'FULL_CONTROL', 'MODIFY', 'READ']);
const NFS4_WRITE = new Set(['WRITE_DATA', 'FULL_CONTROL', 'MODIFY']);
const NFS4_KNOWN = new Set([
  'READ_DATA', 'WRITE_DATA', 'APPEND_DATA', 'READ_NAMED_ATTRS', 'WRITE_NAMED_ATTRS', 'EXECUTE',
  'DELETE_CHILD', 'READ_ATTRIBUTES', 'WRITE_ATTRIBUTES', 'DELETE', 'READ_ACL', 'WRITE_ACL',
  'WRITE_OWNER', 'SYNCHRONIZE', 'FULL_CONTROL', 'MODIFY', 'READ', 'TRAVERSE', 'NOPERM',
]);

/** Null where a permission name is not one this reads. */
function nfs4Covers(permissions: string[] | null, right: Right): boolean | null {
  if (permissions === null) return null;
  const granting = right === 'read' ? NFS4_READ : NFS4_WRITE;
  if (permissions.some((name) => granting.has(name))) return true;
  return permissions.every((name) => NFS4_KNOWN.has(name)) ? false : null;
}

function nfs4Matches(entry: AccessEntry, acl: Acl, account: Account): boolean | null {
  switch (entry.tag) {
    case 'owner@':
      return isAccount(account, acl.owner_uid);
    case 'group@':
      return inGroup(account, acl.owner_gid);
    case 'everyone@':
      return true;
    case 'USER':
      return isAccount(account, entry.id);
    case 'GROUP':
      return inGroup(account, entry.id);
    default:
      return null;
  }
}

/**
 * First entry naming the account and the right decides. An entry that might
 * have decided and could not be weighed stops the walk, since the entries
 * after it might never have been reached.
 */
function nfs4Finding(acl: Acl, entries: AccessEntry[], account: Account, right: Right): Finding {
  for (const [index, entry] of entries.entries()) {
    const applies = and3(nfs4Matches(entry, acl, account), nfs4Covers(entry.permissions, right));
    if (applies === false || entry.children_only === true) continue;
    const label = aclEntryLabel(entry, index, acl);
    if (applies === null || entry.children_only === null || entry.access === null) {
      return unweighed(label, 'may decide it');
    }
    return entry.access === 'ALLOW' ? allow(`${label} allows it`) : refuse(`${label} denies it`);
  }
  return refuse('no entry of the filesystem ACL allows it to this account or to a group it is in');
}

const POSIX_TAGS = new Set(['USER_OBJ', 'USER', 'GROUP_OBJ', 'GROUP', 'MASK', 'OTHER']);

/** An absent entry (no `MASK`) caps nothing. */
function posixCovers(entry: AccessEntry | undefined, right: Right): boolean | null {
  if (entry === undefined) return true;
  if (entry.permissions === null) return null;
  return entry.permissions.includes(right === 'read' ? 'READ' : 'WRITE');
}

/**
 * As the kernel does: owner, else named user, else every matching group entry
 * (a match granting nothing refuses rather than falling through), else `OTHER`.
 * `MASK` caps all but the owner and `OTHER`.
 */
function posixFinding(acl: Acl, labelled: Labelled[], account: Account, right: Right): Finding {
  const posix: PosixAcl = {
    labelled,
    mask: labelled.find((found) => found.entry.tag === 'MASK')?.entry,
    right,
  };
  const owner = isAccount(account, acl.owner_uid);
  if (owner === null) return unknown("the path's owner or the account's uid could not be read");
  const tagged = (tag: string) => posix.labelled.find((found) => found.entry.tag === tag);
  if (owner) {
    const own = tagged('USER_OBJ');
    return own === undefined
      ? unknown('the account owns the path and the ACL carries no USER_OBJ entry')
      : posixDecide(posix, own, false);
  }
  const users = posix.labelled.filter((found) => found.entry.tag === 'USER');
  const named = users.find((found) => isAccount(account, found.entry.id) === true);
  if (named !== undefined) return posixDecide(posix, named, true);
  if (users.some((found) => isAccount(account, found.entry.id) === null)) {
    return unknown(
      'a USER entry of the filesystem ACL names no uid, so whether it is this account cannot be told',
    );
  }
  const group = posixGroupClass(posix, acl, account);
  if (group !== null) return group;
  const other = tagged('OTHER');
  return other === undefined
    ? unknown('the filesystem ACL carries no OTHER entry for an account it does not name')
    : posixDecide(posix, other, false);
}

interface Labelled {
  entry: AccessEntry;
  label: string;
}

interface PosixAcl {
  labelled: Labelled[];
  mask: AccessEntry | undefined;
  right: Right;
}

function posixDecide(posix: PosixAcl, found: Labelled, masked: boolean): Finding {
  const own = posixCovers(found.entry, posix.right);
  const covers = masked ? and3(own, posixCovers(posix.mask, posix.right)) : own;
  if (covers === null) return unknown(`${found.label} could not be weighed for this account`);
  if (covers) return allow(`${found.label} allows it`);
  const capped = own === true ? ', after the MASK entry' : '';
  return refuse(`${found.label} does not allow it${capped}`);
}

/** Null where no group entry names the account, so `OTHER` decides. */
function posixGroupClass(posix: PosixAcl, acl: Acl, account: Account): Finding | null {
  const candidates = posix.labelled
    .filter((found) => found.entry.tag === 'GROUP_OBJ' || found.entry.tag === 'GROUP')
    .map((found) => ({
      found,
      member: inGroup(account, found.entry.tag === 'GROUP_OBJ' ? acl.owner_gid : found.entry.id),
    }));
  const matched = candidates
    .filter((candidate) => candidate.member === true)
    .map((candidate) => posixDecide(posix, candidate.found, true));
  const granted = matched.find((finding) => finding.allowed === true);
  if (granted !== undefined) return granted;
  if (candidates.some((candidate) => candidate.member === null)) {
    const why = account.groupsError ?? 'an entry names no gid';
    return unknown(
      `whether the account is in a group the filesystem ACL names could not be told: ${why}`,
    );
  }
  if (matched.length === 0) return null;
  return matched.find((finding) => finding.allowed === null) ?? matched[0];
}

function aclFinding(
  layers: Pick<ShareLayers, 'acl' | 'aclError'>,
  account: Account,
  right: Right,
): Finding {
  const acl = layers.acl;
  if (acl === null) {
    return unknown(`the filesystem ACL could not be read: ${layers.aclError ?? NO_REASON}`);
  }
  if (acl.type === 'DISABLED') {
    return unknown(
      'ACLs are switched off on the path, and the Unix mode bits that then decide are not read here',
    );
  }
  if (acl.entries === null) return unknown("the filesystem ACL's entries could not be read");
  if (acl.type === 'NFS4') return nfs4Finding(acl, acl.entries, account, right);
  if (acl.type !== 'POSIX1E') {
    return unknown("the system named no ACL type the filesystem ACL's entries can be weighed in");
  }
  // A `default` entry never applies to the path itself. An unknown tag might be
  // the `MASK` or the account's own entry, so it cannot be skipped.
  if (acl.entries.some((entry) => entry.children_only === null)) {
    return unknown('an entry of the filesystem ACL could not be told apart from a default entry');
  }
  const untagged = acl.entries.findIndex((entry) => !POSIX_TAGS.has(entry.tag ?? ''));
  if (untagged >= 0) {
    return unweighed(aclEntryLabel(acl.entries[untagged], untagged, acl), 'may decide it');
  }
  // Labelled before default entries are dropped, so positions match the result's `acl.entries`.
  const labelled = acl.entries
    .map((entry, index) => ({ entry, label: aclEntryLabel(entry, index, acl) }))
    .filter(({ entry }) => entry.children_only === false);
  return posixFinding(acl, labelled, account, right);
}

/** A refusal outranks an unknown. */
function combine(findings: Finding[]): RightAnswer {
  const reasons = (list: Finding[]) =>
    list.flatMap((finding) => (finding.reason === null ? [] : [finding.reason]));
  const refused = findings.find((finding) => finding.allowed === false);
  if (refused !== undefined) return { allowed: false, reasons: reasons([refused]) };
  const unsettled = findings.filter((finding) => finding.allowed === null);
  if (unsettled.length > 0) return { allowed: null, reasons: reasons(unsettled) };
  return { allowed: true, reasons: reasons(findings) };
}

function level(read: boolean | null, write: boolean | null): AccountAccess['access'] {
  if (read === null || write === null) return 'UNKNOWN';
  if (read) return write ? 'READ_WRITE' : 'READ';
  return write ? 'WRITE_ONLY' : 'NONE';
}

/** Gates that refuse everyone still refuse an account that could not be read. */
function unreadAccount(read: { username: string; error: string }, both: Finding[], writeOnly: Finding[]): AccountAccess {
  const unread = unknown(read.error);
  const readAnswer = combine([...both, unread]);
  const writeAnswer = combine([...both, ...writeOnly, unread]);
  return {
    username: read.username,
    uid: null,
    groups: null,
    access: level(readAnswer.allowed, writeAnswer.allowed),
    read: readAnswer,
    write: writeAnswer,
  };
}

function answered(account: Account, answers: Record<Right, RightAnswer>): AccountAccess {
  return {
    username: account.username,
    uid: account.uid,
    groups: account.groups === null ? null : account.groups.map(({ name, gid }) => ({ name, gid })),
    access: level(answers.read.allowed, answers.write.allowed),
    read: answers.read,
    write: answers.write,
  };
}

/** Null `enabled`/`readOnly`: the create sends none. */
export interface PlannedSmbShare {
  enabled: boolean | null;
  readOnly: boolean | null;
  acl: Acl | null;
  aclError: string | null;
}

/**
 * For a share `smb_share_create` is about to make. No share-level ACL exists
 * yet, so none is weighed. A `readonly` not sent is the system's unread
 * default, so writing stays unknown; an `enabled` not sent is not weighed.
 */
export function plannedSmbAccess(share: PlannedSmbShare, read: AccountRead): AccountAccess {
  const both: Finding[] = [];
  if (share.enabled === false) both.push(refuse('the share will be created switched off (enabled false)'));
  const writeOnly: Finding[] = [];
  if (share.readOnly === true) writeOnly.push(refuse('the share will be served read-only'));
  if (share.readOnly === null) {
    writeOnly.push(unknown("whether the share will be read-only is the system's default, which is not read here"));
  }
  if (!('account' in read)) return unreadAccount(read, both, writeOnly);
  const account = read.account;
  const gated = [...both, ...smbAccountGates(account)];
  const answers = Object.fromEntries(
    RIGHTS.map((right) => {
      const findings = right === 'write' ? [...gated, ...writeOnly] : [...gated];
      findings.push(aclFinding(share, account, right));
      return [right, combine(findings)];
    }),
  ) as Record<Right, RightAnswer>;
  return answered(account, answers);
}

/** The filesystem ACL alone, with no share in front: an app's run-as user on a folder. */
export function pathAccess(layers: Pick<ShareLayers, 'acl' | 'aclError'>, read: AccountRead): AccountAccess {
  if (!('account' in read)) return unreadAccount(read, [], []);
  const account = read.account;
  const answers = Object.fromEntries(
    RIGHTS.map((right) => [right, combine([aclFinding(layers, account, right)])]),
  ) as Record<Right, RightAnswer>;
  return answered(account, answers);
}

export function accountAccess(layers: ShareLayers, read: AccountRead): AccountAccess {
  if (!('account' in read)) {
    const share = shareGates(layers);
    return unreadAccount(read, share.both, share.writeOnly);
  }
  const account = read.account;
  const gated = gates(layers, account);
  // Under an identity mapping the ACL answers for the mapped identity, not this account.
  const mapped = layers.nfs !== null && nfsMappingGates(layers.nfs, account).length > 0;
  const answers = Object.fromEntries(
    RIGHTS.map((right) => {
      const findings = [...gated[right]];
      if (layers.protocol === 'SMB') findings.push(shareAclFinding(layers, account, right));
      if (!mapped) findings.push(aclFinding(layers, account, right));
      return [right, combine(findings)];
    }),
  ) as Record<Right, RightAnswer>;
  return answered(account, answers);
}
