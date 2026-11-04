import { firstValueFrom } from 'rxjs';
import type { ToolContext } from '@/catalog/tool';
import {
  booleanOrNull,
  errorText,
  idList,
  numberOrNull,
  plural,
  recordOrNull,
  strictTextList,
  textOrNull,
} from '@/tools/common';

/**
 * Whether a change to one account would leave this system with no account
 * able to administer it — `user_set_locked`'s lock and `user_update`'s group
 * change (truenas-mcp#72). Not a family and not a tool.
 *
 * An account counts as able to administer where it is local, `locked` is
 * false, `password_disabled` is false, and its primary group or one of its
 * other groups is named in `local_groups` by a privilege whose `roles` hold
 * `FULL_ADMIN`. That is password login to an account holding full access, the
 * route a person takes back in. API keys are not counted, since whether a
 * lock stops them is not established (#188), and nor is any account a
 * directory service provides.
 *
 * EVERY ANSWER IS THREE-VALUED, and only a definite one refuses. Another
 * account that definitely counts settles it. Where none does and something
 * could not be read, the plan states plainly that none may be left. Only
 * where everything was read and no other account counts is the change
 * refused. An account that could not be read is never counted as an
 * administrator (#93): counting it would be the reassuring guess.
 */

/** Three-valued, as `share-account-access.ts`'s rights are. */
type Answer = 'YES' | 'NO' | 'UNKNOWN';

/** The role that makes a privilege's groups administrators here. */
const ADMIN_ROLE = 'FULL_ADMIN';

/** What `privilege.query` answered, or why it could not be read. */
export type PrivilegeRead = { rows: unknown[] } | { error: string };

/** Every privilege, read once so the plan's sentences and the check share it. */
export async function readPrivileges(ctx: ToolContext): Promise<PrivilegeRead> {
  try {
    const rows: unknown = await firstValueFrom(ctx.system.client.api.query('privilege.query'));
    return Array.isArray(rows) ? { rows } : { error: 'privilege.query did not answer with a list' };
  } catch (reason) {
    return { error: `privilege.query failed: ${errorText(reason)}` };
  }
}

/**
 * The local groups that hold `FULL_ADMIN`, by record id and by gid, and the
 * groups that may: those of a privilege whose `roles` could not be read.
 * `unread` names what stops the answer being complete.
 */
interface AdminGroups {
  ids: Set<number>;
  gids: Set<number>;
  maybeIds: Set<number>;
  maybeGids: Set<number>;
  /**
   * Whether an entry names its group by gid alone. An account names its other
   * groups by record id only, so such an entry cannot be ruled out for them.
   */
  gidOnly: boolean;
  unread: string[];
}

function adminGroups(rows: unknown[]): AdminGroups {
  const groups: AdminGroups = {
    ids: new Set(),
    gids: new Set(),
    maybeIds: new Set(),
    maybeGids: new Set(),
    gidOnly: false,
    unread: [],
  };
  for (const row of rows) {
    const privilege = recordOrNull(row);
    const roles = strictTextList(privilege?.['roles']);
    if (roles !== null && !roles.includes(ADMIN_ROLE)) continue;
    const label = textOrNull(privilege?.['name']) ?? 'a privilege whose name could not be read';
    const entries = privilege?.['local_groups'];
    if (!Array.isArray(entries)) {
      groups.unread.push(`which local groups ${label} is granted to could not be read`);
      continue;
    }
    const [ids, gids] = roles === null ? [groups.maybeIds, groups.maybeGids] : [groups.ids, groups.gids];
    for (const entry of entries) {
      const id = numberOrNull(recordOrNull(entry)?.['id']);
      const gid = numberOrNull(recordOrNull(entry)?.['gid']);
      if (id === null && gid === null) groups.unread.push(`${label} names a local group that could not be read`);
      if (id === null && gid !== null) {
        groups.gidOnly = true;
        groups.unread.push(`${label} names a group by gid ${gid} alone, which an account's other groups cannot be matched on`);
      }
      if (id !== null) ids.add(id);
      if (gid !== null) gids.add(gid);
    }
    if (roles === null) groups.unread.push(`whether ${label} holds ${ADMIN_ROLE} could not be read`);
    if (!emptyList(privilege?.['ds_groups'])) {
      groups.unread.push(`${label} is also granted to directory-service groups, whose members are not read`);
    }
  }
  return groups;
}

/** Whether a privilege's `ds_groups` is a list known to be empty. */
function emptyList(value: unknown): boolean {
  return Array.isArray(value) && value.length === 0;
}

/** AND over three values: any NO decides, then any UNKNOWN. */
function all(answers: Answer[]): Answer {
  if (answers.includes('NO')) return 'NO';
  return answers.includes('UNKNOWN') ? 'UNKNOWN' : 'YES';
}

/** Whether the account's groups hold `FULL_ADMIN`. */
function holdsAdmin(account: Record<string, unknown>, groups: AdminGroups): Answer {
  const primary = recordOrNull(account['group']);
  const primaryId = numberOrNull(primary?.['id']);
  const primaryGid = numberOrNull(primary?.['gid']);
  const others = idList(account['groups']);
  const ids = [...(primaryId === null ? [] : [primaryId]), ...(others ?? [])];
  if (ids.some((id) => groups.ids.has(id)) || (primaryGid !== null && groups.gids.has(primaryGid))) return 'YES';
  const maybe = ids.some((id) => groups.maybeIds.has(id)) || (primaryGid !== null && groups.maybeGids.has(primaryGid));
  const unmatched = groups.gidOnly && (others === null || others.length > 0);
  return maybe || unmatched || others === null || (primaryId === null && primaryGid === null) ? 'UNKNOWN' : 'NO';
}

/** Whether a boolean field reads as exactly `wanted`, three-valued. */
function flag(value: unknown, wanted: boolean): Answer {
  const read = booleanOrNull(value);
  if (read === null) return 'UNKNOWN';
  return read === wanted ? 'YES' : 'NO';
}

/** Whether one account counts as able to administer, by the rule above. */
function administers(account: Record<string, unknown>, groups: AdminGroups): Answer {
  return all([
    flag(account['local'], true),
    flag(account['locked'], false),
    flag(account['password_disabled'], false),
    holdsAdmin(account, groups),
  ]);
}

/**
 * The answer for a change: `UNAFFECTED` where the account is not shown to
 * administer now or still does afterwards, `REMAINS` naming other accounts
 * that do, `UNESTABLISHED` with why, and `NONE_AFTER`, which refuses.
 */
export type Lockout =
  | { kind: 'UNAFFECTED' }
  | { kind: 'REMAINS'; names: string[] }
  | { kind: 'UNESTABLISHED'; reasons: string[]; readFailed: boolean }
  | { kind: 'NONE_AFTER' };

/**
 * Whether changing account `id` the way `after` does leaves an administrator.
 * Reads every local account; `privileges` is read here unless the caller
 * already has it. The filter is bandwidth, and `local` is checked on each row.
 */
export async function lockout(
  ctx: ToolContext,
  id: number,
  after: (account: Record<string, unknown>) => Record<string, unknown>,
  privileges?: PrivilegeRead,
): Promise<Lockout> {
  const read = privileges ?? (await readPrivileges(ctx));
  const accounts = await readLocalAccounts(ctx);
  if ('error' in read || 'error' in accounts) {
    const reasons = [read, accounts].flatMap((answer) => ('error' in answer ? [answer.error] : []));
    return { kind: 'UNESTABLISHED', reasons, readFailed: true };
  }
  return weigh(accounts.rows.map(recordOrNull), id, after, adminGroups(read.rows));
}

/** Every local account, or why they could not be read. */
async function readLocalAccounts(ctx: ToolContext): Promise<{ rows: unknown[] } | { error: string }> {
  try {
    const rows: unknown = await firstValueFrom(ctx.system.client.api.query('user.query', [['local', '=', true]]));
    return Array.isArray(rows) ? { rows } : { error: 'user.query did not answer with a list' };
  } catch (reason) {
    return { error: `user.query failed: ${errorText(reason)}` };
  }
}

function weigh(
  rows: (Record<string, unknown> | null)[],
  id: number,
  after: (account: Record<string, unknown>) => Record<string, unknown>,
  groups: AdminGroups,
): Lockout {
  const target = rows.find((row) => row !== null && numberOrNull(row['id']) === id) ?? null;
  const reasons = [...groups.unread];
  const now = target === null ? 'UNKNOWN' : administers(target, groups);
  const afterwards = target === null ? 'UNKNOWN' : administers(after(target), groups);
  if (target === null) {
    reasons.push(`the account with id ${id} was not in the listing of local accounts`);
  } else if (now === 'NO' || afterwards === 'YES') {
    return { kind: 'UNAFFECTED' };
  } else {
    if (now === 'UNKNOWN') reasons.push('whether the account itself can administer now could not be read');
    if (afterwards === 'UNKNOWN') reasons.push('whether the account itself can still administer afterwards could not be read');
  }
  const others = rows.filter((row) => row === null || numberOrNull(row['id']) !== id);
  const names = others.flatMap((row) => (row !== null && administers(row, groups) === 'YES' ? [accountName(row)] : []));
  if (names.length > 0) return { kind: 'REMAINS', names };
  const unknown = others.filter((row) => row === null || administers(row, groups) === 'UNKNOWN').length;
  if (unknown > 0) reasons.push(`whether ${plural(unknown, 'other local account')} can administer could not be read`);
  return reasons.length > 0 ? { kind: 'UNESTABLISHED', reasons, readFailed: false } : { kind: 'NONE_AFTER' };
}

/** An account as the plan names it: by username, quoted, or else by id. */
function accountName(row: Record<string, unknown>): string {
  const username = textOrNull(row['username']);
  return username === null ? `id ${numberOrNull(row['id']) ?? 'unread'}` : `"${username}"`;
}

/** What counts, worded once for the plans and the refusal. */
export const ADMIN_MEANS =
  `local, not locked, with password login on, and in a group holding a privilege with the ${ADMIN_ROLE} role`;

/** The plan's sentence for an answer; empty where there is nothing to say. Never called with `NONE_AFTER`. */
export function lockoutSentence(answer: Lockout): string {
  if (answer.kind === 'REMAINS') {
    const more = answer.names.length > 5 ? ` and ${answer.names.length - 5} more` : '';
    return (
      ` Afterwards ${plural(answer.names.length, 'other account')} can still administer this system ` +
      `(${ADMIN_MEANS}): ${answer.names.slice(0, 5).join(', ')}${more}.`
    );
  }
  if (answer.kind === 'UNESTABLISHED') {
    const again = answer.readFailed ? ' If a read still fails when the change is sent, nothing is changed.' : '';
    return (
      ' WHETHER ANY ACCOUNT CAN STILL ADMINISTER THIS SYSTEM AFTERWARDS COULD NOT BE ESTABLISHED ' +
      `(${answer.reasons.join('; ')}). If none can, AFTER THIS, NO ACCOUNT CAN ADMINISTER THIS SYSTEM.${again}`
    );
  }
  return '';
}

/**
 * Throws where the change leaves no administrator; returns the answer otherwise.
 * `sending` is set in `execute`, where a read that FAILED refuses too: the plan
 * may have shown an administrator that the failed read would have found gone,
 * and nothing there can say so to the approver. Data that was read but is
 * incomplete does not refuse, since the plan stated it.
 */
export function refuseLockout(answer: Lockout, label: string, nothing: string, sending = false): Lockout {
  if (answer.kind === 'NONE_AFTER') {
    throw new Error(
      `After this, no account can administer this system: ${label} is the last account found that is ` +
        `${ADMIN_MEANS}, and the change would leave it unable to. ${nothing} — \`privileges_list\` ` +
        'reports which groups hold which roles',
    );
  }
  if (sending && answer.kind === 'UNESTABLISHED' && answer.readFailed) {
    throw new Error(
      'Whether any account can still administer this system after the change could not be read when ' +
        `it was sent (${answer.reasons.join('; ')}). ${nothing}`,
    );
  }
  return answer;
}
