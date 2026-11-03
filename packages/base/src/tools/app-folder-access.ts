import { firstValueFrom } from 'rxjs';
import type { SystemHandle } from '@/catalog/tool';
import { errorText, NO_REASON } from '@/tools/common';
import { type AccountRead, type RightAnswer, pathAccess, readAccountByUid } from '@/tools/share-account-access';
import { readAcl } from '@/tools/shares';
import { folderAclStep, folderPermissionsStep, webUiSentence } from '@/tools/web-ui';

/**
 * Whether the account an app runs as can reach the folders `app_install`
 * attaches, and the one ACL entry the install adds where the caller asks for it
 * (truenas-mcp#52). Internal, as `app-form.ts` is: not a family, not exported
 * from `src/index.ts`.
 *
 * The entry goes through the install form's own ACL option: with
 * `host_path_config.acl_enable` true the middleware hands `acl` to
 * `filesystem.add_to_acl`, which appends only the entries the folder lacks, with
 * inheritance, and reapplies the result to everything inside. That reapplying is
 * why it requires `force` on a path that holds anything, and why this module
 * NEVER SENDS `force`: the middleware refuses the whole install where a folder
 * given an entry holds files, so nothing already in a folder is changed.
 *
 * The entry is the narrowest that works: one, for the run-as user alone, `READ`
 * for a folder attached read-only and `MODIFY` for one attached read-write.
 *
 * WHICH FOLDERS GET ONE IS AN ARGUMENT, `grant_access`, and nothing else
 * decides it. The token binds the arguments and not what the system held when
 * the plan was made, so an entry chosen from reads made in `execute` would be
 * one the approval never showed. The plan weighs the folders, offers the entry
 * where it would work, and refuses a `grant_access` it cannot honour; `execute`
 * reads no folder and sends an entry for exactly the folders that asked.
 */

/** One of the person's folders, as it is attached. */
export interface AttachedFolder {
  path: string;
  readOnly: boolean;
  /** Whether the caller asked for the run-as user's entry on this folder. */
  grantAccess: boolean;
}

/** The access the run-as user's entry gives. */
export type Grant = 'READ' | 'MODIFY';

/** The entry a folder is sent: a pure function of the arguments. */
export function grantFor(folder: AttachedFolder): Grant | null {
  if (!folder.grantAccess) return null;
  return folder.readOnly ? 'READ' : 'MODIFY';
}

/** What the app needs to be told about the folders. */
export interface AppAccount {
  /** The run-as user id the form defaults to. */
  uid: number;
  /** The app as the plan names it. */
  title: string;
  /** Whether the install form takes an ACL entry (`FolderEntryShape.acl`). */
  canGrant: boolean;
}

/** The ACL types `filesystem.add_to_acl` adds an entry in. */
const GRANTABLE = new Set(['NFS4', 'POSIX1E']);

/** The run-as account, or why it could not be read: a uid the system lists no account for is the second. */
async function readRunAs(system: SystemHandle, uid: number): Promise<AccountRead> {
  try {
    return await readAccountByUid(system, uid);
  } catch (reason) {
    return { username: `user ID ${uid}`, error: errorText(reason) };
  }
}

/** The account as a sentence names it. */
function accountName(read: AccountRead, uid: number): string {
  return 'account' in read ? `the "${read.account.username}" user (user ID ${uid})` : `user ID ${uid}`;
}

/**
 * What the plan says once where any folder is given an entry: what the call
 * sends does not depend on what the folders hold by then.
 */
export const GRANT_SENT_SENTENCE =
  "The folders' permissions, and whether they are empty, were read when this plan was made and are not read " +
  'again: the call sends an entry for exactly the folders above that are given one, and for no other, ' +
  "naming the user the install form runs the app as when the call is made. It never sends `force`, so where " +
  'such a folder holds files by the time of the call, the system refuses the whole install: nothing is ' +
  "installed and that folder's permissions are not changed, though where more than one folder is given an entry, " +
  'the entry for another of them may already have been added.';

/** Whether the folder holds nothing, or why that could not be read. */
async function emptiness(system: SystemHandle, path: string): Promise<{ empty: boolean | null; error: string | null }> {
  try {
    const listed = await firstValueFrom(system.client.api.call('filesystem.listdir', [path, [], { limit: 1 }]));
    return Array.isArray(listed)
      ? { empty: listed.length === 0, error: null }
      : { empty: null, error: 'filesystem.listdir did not answer with a list' };
  } catch (reason) {
    return { empty: null, error: `filesystem.listdir failed: ${errorText(reason)}` };
  }
}

/** The reasons behind the first answer that does not allow the access, in one clause. */
function shortfall(needed: RightAnswer[]): { refused: boolean; reasons: string } {
  const answer = needed.find((a) => a.allowed === false) ?? needed.find((a) => a.allowed === null);
  const refused = answer?.allowed === false;
  return { refused, reasons: answer === undefined || answer.reasons.length === 0 ? NO_REASON : answer.reasons.join('; ') };
}

interface Weighing {
  folder: AttachedFolder;
  app: AppAccount;
  who: string;
  what: string;
  doesNot: string;
  refused: boolean;
}

/** A folder no entry can be given to, and where a person gives access instead. Throws where one was asked for. */
function withheld(w: Weighing, because: string, disabled = false): string {
  const step = (disabled ? folderPermissionsStep : folderAclStep)(
    w.folder.path,
    `give ${w.who} ${w.folder.readOnly ? 'Read' : 'Modify'} access, applied to what the folder holds, then save`,
  );
  const account = `The folder "${w.folder.path}" ${w.doesNot}, and no entry can be given here because ${because}`;
  if (w.folder.grantAccess) {
    throw new Error(
      `${account}, so "grant_access" cannot be honoured for it. ${webUiSentence(step)} Pass "grant_access" ` +
        'false for this folder to install without the entry.',
    );
  }
  return (
    `${account}, so ${w.app.title} will ${w.refused ? 'probably not' : 'possibly not'} be able to ${w.what} it. ` +
    `${webUiSentence(step)} Approving this installs the app anyway.`
  );
}

/** The sentence for an empty folder an entry would let the account into, given or only offered. */
function grantable(w: Weighing, grant: Grant, unsure: string): string {
  const entry = `one ${grant} entry for that user alone, added to the folder's permissions through the install form's ACL option`;
  if (!w.folder.grantAccess) {
    return (
      `The folder "${w.folder.path}" ${w.doesNot}. It is empty, so ${entry} would let it in${unsure}; plan again ` +
      `with "grant_access": true on this folder to give it. As planned, nothing is added, so ${w.app.title} will ` +
      `${w.refused ? 'probably not' : 'possibly not'} be able to ${w.what} it.`
    );
  }
  return (
    `Give ${w.app.title}, which runs as ${w.who}, ${w.what} access to "${w.folder.path}"${unsure}: ${entry} and ` +
    'inherited by what is later put in it. The folder is empty; nothing already in the folder is changed, and no ' +
    'existing entry is removed or altered.'
  );
}

/** One folder: already reachable, given or offered one entry, or left as it is with the reason. */
async function weighFolder(system: SystemHandle, folder: AttachedFolder, app: AppAccount, account: AccountRead): Promise<string> {
  const { acl, error } = await readAcl(system, folder.path);
  const access = pathAccess({ acl, aclError: error }, account);
  const needed = folder.readOnly ? [access.read] : [access.read, access.write];
  const who = accountName(account, app.uid);
  const what = folder.readOnly ? 'read' : 'read and write';
  if (needed.every((a) => a.allowed === true)) {
    const lets = `The folder "${folder.path}" already lets ${who} ${what} it, so`;
    if (folder.grantAccess) {
      throw new Error(`${lets} there is nothing for "grant_access" to add; pass it false for this folder.`);
    }
    return `${lets} nothing is added to its permissions.`;
  }
  const { refused, reasons } = shortfall(needed);
  const doesNot = refused
    ? `does not let ${who}, the account ${app.title} runs as, ${what} it (${reasons})`
    : `may not let ${who}, the account ${app.title} runs as, ${what} it: that could not be established (${reasons})`;
  const w: Weighing = { folder, app, who, what, doesNot, refused };
  if (acl === null) return withheld(w, `its permissions could not be read (${error ?? NO_REASON})`);
  if (acl.type === 'DISABLED') return withheld(w, 'ACLs are switched off on it', true);
  if (!GRANTABLE.has(acl.type ?? '')) return withheld(w, 'the system named no ACL type an entry can be added in');
  if (!app.canGrant) return withheld(w, "the app's install form offers no way to give it");
  const held = await emptiness(system, folder.path);
  if (held.empty === null) return withheld(w, `whether it holds anything could not be read (${held.error ?? NO_REASON})`);
  if (!held.empty) {
    return withheld(w, 'it already holds files, and this tool never changes the permissions of anything already in a folder');
  }
  const unsure = refused ? '' : `, since whether its permissions already allow that could not be established (${reasons})`;
  return grantable(w, folder.readOnly ? 'READ' : 'MODIFY', unsure);
}

/**
 * The plan's sentence for each folder, weighed for the app's run-as account.
 * Throws where a folder asks for an entry this cannot give. Plan-time reads
 * only: the account and its groups once, and each folder's ACL, and whether it
 * is empty where that decides.
 */
export async function weighFolders(system: SystemHandle, folders: AttachedFolder[], app: AppAccount): Promise<string[]> {
  if (folders.length === 0) return [];
  const account = await readRunAs(system, app.uid);
  const weighed: string[] = [];
  for (const folder of folders) weighed.push(await weighFolder(system, folder, app, account));
  return weighed;
}

/** The `host_path_config.acl` an install sends for a folder given an entry. */
export function aclGrant(path: string, uid: number, grant: Grant): Record<string, unknown> {
  return { path, entries: [{ id_type: 'USER', id: uid, access: grant }], options: { force: false } };
}

/** The granted folder the refusal's `additional_storage.<n>` names, or null where it names none. */
function refusedFolder(error: string, folders: AttachedFolder[]): AttachedFolder | null {
  const index = /additional_storage\.(\d+)/.exec(error)?.[1];
  const folder = index === undefined ? undefined : folders[Number(index)];
  return folder?.grantAccess === true ? folder : null;
}

/**
 * Where the system refused an install that gave a folder an entry because the
 * folder held data by then — the middleware's `force` refusal — the plain
 * account of it; null for any other outcome. It names the folder the error's
 * index points at, and says the other granted folders' entries were not read
 * back, since the middleware may apply them one at a time.
 */
export function grantRefusal(error: string | null, folders: AttachedFolder[]): string | null {
  const granted = folders.filter((f) => f.grantAccess);
  if (error === null || granted.length === 0 || !/existing data/i.test(error)) return null;
  const named = refusedFolder(error, folders) ?? (granted.length === 1 ? granted[0] : undefined);
  const which =
    named === undefined
      ? `one or more of ${granted.map((f) => `"${f.path}"`).join(', ')}`
      : `"${named.path}"`;
  const others = granted.filter((f) => f !== named).map((f) => `"${f.path}"`);
  let changed = 'no permissions were changed';
  if (named === undefined) changed = 'whether any of their entries was already added was not read';
  else if (others.length > 0) {
    changed = `its permissions were not changed; whether the entry for ${others.join(', ')} was already added was not read`;
  }
  return (
    `The system refused the whole install: ${which} held files by the time of the call, and access is only ever ` +
    `given to an empty folder, so nothing was installed and ${changed}. Plan again for a plan that says what can ` +
    'be done for it.'
  );
}
