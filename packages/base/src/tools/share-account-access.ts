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
 * `share_access`'s answer for one named account: whether it can read and write
 * the share, and which layer decided (#32).
 *
 * Not a family and not a tool. `share_access` reads every layer in front of a
 * share; this module reads the account and its groups and then weighs those
 * layers for that account alone, so the reading of each layer stays in
 * `shares.ts` and is not repeated here. `smb_share_create`'s plan weighs the
 * accounts a share is meant for through the same functions, over the layers
 * that exist before the share does (`plannedSmbAccess`).
 *
 * EVERY ANSWER IS THREE-VALUED. A right is allowed, refused, or not
 * established, and the third is never collapsed into either of the others: a
 * caller told "no access" goes and changes something, and a caller told
 * "access" tells a person to connect. A layer that refuses decides the answer
 * whatever the others could not settle, because access is the narrowest of the
 * layers; a layer that could not be weighed makes the answer UNKNOWN only where
 * none refused. Allowed is the weaker claim of the two: no layer this reads
 * refuses it, which leaves what is not read (the dataset's own `readonly`, an
 * encryption lock, whether the service is running) able to refuse it still.
 */

/** The two rights this answers about. */
type Right = 'read' | 'write';

const RIGHTS: readonly Right[] = ['read', 'write'];

/** One group the account is in, as far as the membership check needs it. */
interface AccountGroup {
  name: string | null;
  gid: number;
  sid: string | null;
}

/** The account, read once and weighed against every layer. */
interface Account {
  username: string;
  uid: number | null;
  sid: string | null;
  smb: boolean | null;
  locked: boolean | null;
  /** Every group the account is in, primary first; null where that could not be read. */
  groups: AccountGroup[] | null;
  /** Why `groups` is null, in words. */
  groupsError: string | null;
}

/** What one layer says about one right. A null reason is a layer that lets it through silently. */
interface Finding {
  allowed: boolean | null;
  reason: string | null;
}

/** The answer for one right, and the reasons behind it. */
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

/** Everything `share_access` has read about the share, as this check weighs it. */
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

/** The account, or the reason it could not be read. */
export type AccountRead = { account: Account } | { username: string; error: string };

/** The SID every principal holds, which a share-level ACL names to mean anyone. */
const EVERYONE_SID = 'S-1-1-0';

const allow = (reason: string | null = null): Finding => ({ allowed: true, reason });
const refuse = (reason: string): Finding => ({ allowed: false, reason });
const unknown = (reason: string): Finding => ({ allowed: null, reason });

/** `a` and `b` both, over three values: a refusal wins over an unknown. */
function and3(a: boolean | null, b: boolean | null): boolean | null {
  if (a === false || b === false) return false;
  return a === null || b === null ? null : true;
}

/** Whether the account is the principal with this uid, or null where either id is unknown. */
function isAccount(account: Account, uid: number | null): boolean | null {
  return account.uid === null || uid === null ? null : account.uid === uid;
}

/** Whether the account is in the group with this gid, or null where that cannot be told. */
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
 * The groups behind a list of group record ids, in that order.
 *
 * The filter is bandwidth, not the control: each id is found on the response,
 * so a filter the middleware did not apply cannot attribute another group's gid
 * to the account. A group missing from the answer, or one whose gid would not
 * read, makes the whole membership unreadable rather than shorter — a list one
 * group short would answer "not a member" for the group that decides.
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
 * The named account and every group it is in.
 *
 * `user.query` lists the accounts this system holds; a directory-service account
 * is not among them, and a name it does not list is an error rather than an
 * answer, since an account that does not exist and an account with no access
 * are opposite answers. A failed read is not an error: the share's own layers
 * are still worth returning, and the account's answer says why it is unknown.
 *
 * The primary group is a record on the row and the others a list of record ids;
 * both are resolved through `group.query` because a gid, not a record id, is
 * what an ACL names.
 */
export function readAccount(system: SystemHandle, username: string): Promise<AccountRead> {
  return readAccountWhere(system, ['username', '=', username], `named "${username}"`, username);
}

/** The account with this uid, read as `readAccount` reads one by name: `app_install`'s run-as user (#52). */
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
 * What the share and the account say before any ACL is consulted: a disabled
 * share, an account SMB will not authenticate, an NFS mapping that replaces the
 * account's identity, and a read-only switch.
 *
 * The host rules on either protocol are not weighed: they decide which
 * MACHINES may connect, and nothing about an account says which machine it
 * will connect from.
 */
function gates(layers: ShareLayers, account: Account): Record<Right, Finding[]> {
  const share = shareGates(layers);
  const both = [...share.both];
  if (layers.protocol === 'SMB') both.push(...smbAccountGates(account));
  if (layers.nfs !== null) both.push(...nfsMappingGates(layers.nfs, account));
  return { read: both, write: [...both, ...share.writeOnly] };
}

/**
 * The gates that do not depend on the account: whether the share is enabled,
 * which bars both rights, and whether it is served read-only, which bars
 * writing. They still decide where the account could not be read.
 */
function shareGates(layers: ShareLayers): { both: Finding[]; writeOnly: Finding[] } {
  const both: Finding[] = [];
  if (layers.enabled === false) both.push(refuse('the share is disabled (enabled false)'));
  if (layers.enabled === null) both.push(unreported('whether the share is enabled'));
  const writeOnly: Finding[] = [];
  if (layers.readOnly === true) writeOnly.push(refuse('the share is served read-only'));
  if (layers.readOnly === null) writeOnly.push(unreported('whether the share is read-only'));
  return { both, writeOnly };
}

/** A switch the system sent no value for. */
function unreported(what: string): Finding {
  return unknown(`the system reported no value for ${what}`);
}

/** Whether SMB will authenticate the account at all. */
function smbAccountGates(account: Account): Finding[] {
  const found: Finding[] = [];
  const name = `account "${account.username}"`;
  if (account.smb === false) {
    // No tool turns SMB on, so the refusal names where a person does (truenas-mcp#38).
    const step = webUiSentence(smbAccessStep(account.username));
    found.push(refuse(`${name} is not allowed to use SMB (its smb flag is false). ${step}`));
  }
  if (account.smb === null) found.push(unreported(`whether ${name} may use SMB`));
  if (account.locked === true) found.push(refuse(`${name} is locked`));
  if (account.locked === null) found.push(unreported(`whether ${name} is locked`));
  return found;
}

/**
 * An NFS mapping that replaces the identity a request arrives with. The ACL
 * then answers for the mapped account, which is not read here, so the answer
 * names it rather than weighing this account's entries.
 */
function nfsMappingGates(nfs: NfsExport, account: Account): Finding[] {
  const mapped = (field: string, value: string) =>
    unknown(
      `${field} maps every request to "${value}" before the ACL is consulted; ` +
        'ask about that account instead',
    );
  const found: Finding[] = [];
  if (nfs.mapall_user !== null) found.push(mapped('mapall_user', nfs.mapall_user));
  if (nfs.mapall_group !== null) found.push(mapped('mapall_group', nfs.mapall_group));
  // Root is squashed to an anonymous account unless the export maps it, so
  // what a request from root arrives as is decided by the server's squashing
  // rather than by any field here, and the maproot fields alone do not settle it.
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

/** A share-level ACL entry as a reason names it. */
function shareEntryLabel(entry: ShareAclEntry, index: number): string {
  const who =
    entry.name ?? entry.sid ?? (entry.id === null ? 'an unnamed principal' : `id ${entry.id}`);
  const access = entry.access ?? 'unreadable';
  return `share ACL entry ${index + 1} (${who}: ${access} ${entry.permission ?? 'unreadable'})`;
}

/** Whether a share-level ACL entry names the account or a group it is in. */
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

/** Whether a share-level permission includes the right. */
function shareEntryCovers(permission: string | null, right: Right): boolean | null {
  if (permission === 'FULL' || permission === 'CHANGE') return true;
  if (permission === 'READ') return right === 'read';
  return null;
}

/**
 * The SMB share-level ACL, weighed in order as Samba's access check walks it:
 * the first entry naming the account and the right decides, so a deny after an
 * allow that already granted the right changes nothing, and a principal no
 * entry allows is refused. An entry this check cannot place is counted against
 * the answer only where it could have changed it.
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

/** What a share-level ACL entry that applies answers. */
function shareEntryEffect(entry: ShareAclEntry, label: string): Finding {
  if (entry.access === 'ALLOWED') return allow(`${label} allows it`);
  if (entry.access === 'DENIED') return refuse(`${label} denies it`);
  return unweighed(label, 'may decide it');
}

/**
 * An entry that may or may not apply: the answer stands where its effect and
 * the entries after it agree, and is not established where they differ.
 */
function eitherWay(effect: Finding, rest: Finding, label: string): Finding {
  if (effect.allowed !== null && effect.allowed === rest.allowed) return rest;
  if (effect.allowed === null) return unweighed(label, 'may decide it');
  return unweighed(label, effect.allowed ? 'may allow it' : 'may deny it');
}

/** An entry that could have decided the answer and could not be weighed. */
function unweighed(label: string, could: string): Finding {
  return unknown(`${label} ${could}, and could not be weighed for this account`);
}

/** A filesystem ACL entry as a reason names it. */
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

/**
 * Whether an NFS4 entry's permissions include the right, or null where a name
 * is not one this reads.
 */
function nfs4Covers(permissions: string[] | null, right: Right): boolean | null {
  if (permissions === null) return null;
  const granting = right === 'read' ? NFS4_READ : NFS4_WRITE;
  if (permissions.some((name) => granting.has(name))) return true;
  return permissions.every((name) => NFS4_KNOWN.has(name)) ? false : null;
}

/** Whether an NFS4 entry names the account, by its tag. */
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
 * An NFS4 ACL, weighed in order: the first entry naming the account and the
 * right decides it, and a right no entry grants is refused. An entry that
 * might have decided and could not be weighed stops the walk, since every
 * entry after it might never have been reached.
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

/** Whether a POSIX entry's permissions include the right. */
function posixCovers(entry: AccessEntry | undefined, right: Right): boolean | null {
  if (entry === undefined) return true;
  if (entry.permissions === null) return null;
  return entry.permissions.includes(right === 'read' ? 'READ' : 'WRITE');
}

/**
 * A POSIX ACL, weighed the way the kernel does: the owner's entry if the
 * account owns the path, else its own named entry, else every group entry it
 * matches — where a match that grants nothing refuses, and does not fall
 * through — else `OTHER`. Every entry but the owner's and `OTHER` is capped by
 * the `MASK` entry where there is one.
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

/** An entry beside the label a reason names it by. */
interface Labelled {
  entry: AccessEntry;
  label: string;
}

/** A POSIX ACL's entries, its `MASK`, and the right being weighed. */
interface PosixAcl {
  labelled: Labelled[];
  mask: AccessEntry | undefined;
  right: Right;
}

/** What one POSIX entry gives the right, capped by the `MASK` where `masked`. */
function posixDecide(posix: PosixAcl, found: Labelled, masked: boolean): Finding {
  const own = posixCovers(found.entry, posix.right);
  const covers = masked ? and3(own, posixCovers(posix.mask, posix.right)) : own;
  if (covers === null) return unknown(`${found.label} could not be weighed for this account`);
  if (covers) return allow(`${found.label} allows it`);
  const capped = own === true ? ', after the MASK entry' : '';
  return refuse(`${found.label} does not allow it${capped}`);
}

/**
 * The group class of a POSIX ACL, or null where no group entry names the
 * account. Any matching entry that grants the right is enough; a match that
 * grants nothing refuses rather than falling through to `OTHER`.
 */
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

/** The filesystem ACL on the path, for one right. */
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
  // A POSIX `default` entry never applies to the path itself, and one whose
  // kind could not be read might be either. An entry whose tag is not one this
  // weighs might be the `MASK` or the account's own entry, either of which
  // changes the answer for every account.
  if (acl.entries.some((entry) => entry.children_only === null)) {
    return unknown('an entry of the filesystem ACL could not be told apart from a default entry');
  }
  const untagged = acl.entries.findIndex((entry) => !POSIX_TAGS.has(entry.tag ?? ''));
  if (untagged >= 0) {
    return unweighed(aclEntryLabel(acl.entries[untagged], untagged, acl), 'may decide it');
  }
  // Labelled before the default entries are dropped, so a reason names an entry
  // by its position in `acl.entries` as the result reports it.
  const labelled = acl.entries
    .map((entry, index) => ({ entry, label: aclEntryLabel(entry, index, acl) }))
    .filter(({ entry }) => entry.children_only === false);
  return posixFinding(acl, labelled, account, right);
}

/** Every layer's say on one right, folded into one answer. */
function combine(findings: Finding[]): RightAnswer {
  const reasons = (list: Finding[]) =>
    list.flatMap((finding) => (finding.reason === null ? [] : [finding.reason]));
  const refused = findings.find((finding) => finding.allowed === false);
  if (refused !== undefined) return { allowed: false, reasons: reasons([refused]) };
  const unsettled = findings.filter((finding) => finding.allowed === null);
  if (unsettled.length > 0) return { allowed: null, reasons: reasons(unsettled) };
  return { allowed: true, reasons: reasons(findings) };
}

/** The level a caller asked for, from the two rights. */
function level(read: boolean | null, write: boolean | null): AccountAccess['access'] {
  if (read === null || write === null) return 'UNKNOWN';
  if (read) return write ? 'READ_WRITE' : 'READ';
  return write ? 'WRITE_ONLY' : 'NONE';
}

/** The answer for an account that could not be read, beside the gates that refuse everyone. */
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

/** The `account` section's shape, from an account and its two answers. */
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

/** What `smb_share_create` weighs an account through before the share exists. */
export interface PlannedSmbShare {
  /** What the create sends as `enabled`, or null where it sends none. */
  enabled: boolean | null;
  /** What the create sends as `readonly`, or null where it sends none. */
  readOnly: boolean | null;
  acl: Acl | null;
  aclError: string | null;
}

/**
 * An account's access to an SMB share that `smb_share_create` is about to make
 * (truenas-mcp#35): the account's own SMB gates and the filesystem ACL on the
 * path, which exist before the share does.
 *
 * The share-level ACL is NOT weighed, because a share that does not exist yet
 * has none to read; the plan says so beside the answer. A `readonly` the create
 * does not send is the system's default, which is not read, so it leaves the
 * write answer unknown rather than allowed. An `enabled: false` refuses both
 * rights, as a disabled share does in `share_access`; an `enabled` not sent is
 * not weighed, and the plan says its answers are for the share switched on.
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

/**
 * An account's access to a path through its filesystem ACL alone, with no share
 * in front of it: what an app's run-as account reaches in a folder attached to
 * it (`app_install`, #52).
 */
export function pathAccess(layers: Pick<ShareLayers, 'acl' | 'aclError'>, read: AccountRead): AccountAccess {
  if (!('account' in read)) return unreadAccount(read, [], []);
  const account = read.account;
  const answers = Object.fromEntries(
    RIGHTS.map((right) => [right, combine([aclFinding(layers, account, right)])]),
  ) as Record<Right, RightAnswer>;
  return answered(account, answers);
}

/** The account's access to the share, weighed through every layer. */
export function accountAccess(layers: ShareLayers, read: AccountRead): AccountAccess {
  if (!('account' in read)) {
    // A share that refuses everyone refuses this account too, read or not.
    const share = shareGates(layers);
    return unreadAccount(read, share.both, share.writeOnly);
  }
  const account = read.account;
  const gated = gates(layers, account);
  // A mapping that replaces the account's identity leaves its ACL entries with
  // nothing to say: a refusal of this account there is not a refusal of the
  // identity the request actually arrives as.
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
