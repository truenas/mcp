import { firstValueFrom } from 'rxjs';
import type { QueryEntity } from '@truenas/api-client';
import { Role } from '@/interfaces';
import {
  ApiSurface,
  MutatingTool,
  PlanStep,
  ReadOnlyTool,
  SystemHandle,
  ToolContext,
} from '@/catalog/tool';
import {
  agreement,
  booleanOrNull,
  effectiveLimit,
  errorText,
  idList,
  NONE_REPORTED,
  numberOrNull,
  plural,
  readStep,
  recordOrNull,
  refuseArgs,
  rowWithId,
  strictTextList,
  switchOutcome,
  textOrNull,
  plainPathArg,
  requiredId,
} from '@/tools/common';
import { AccountRef, passwordStep, smbAccessStep, webUiSentence } from '@/tools/web-ui';
import {
  lockout,
  lockoutSentence,
  PrivilegeRead,
  readPrivileges,
  refuseLockout,
} from '@/tools/account-admins';

/**
 * Accounts family. The account record holds `unixhash`, `smbhash`, `sshpubkey`
 * and `password_history`, the directory services config embeds the bind
 * credential, and a privilege embeds whole groups: every field returned is
 * named here so a credential a later release adds cannot reach a caller.
 */

/**
 * A system joined to a directory answers `user.query` with tens of thousands
 * of accounts. The bound applies to each list separately. The numbers are this
 * family's own; the bounding is `effectiveLimit` in `common.ts`.
 */
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

interface GroupRow {
  id: number;
  gid: number;
  name: string | null;
  local: boolean;
}

/** Null `gid`/`name`: a membership that could not be placed, never one that is not there. */
interface GroupReference {
  id: number | null;
  gid: number | null;
  name: string | null;
}

interface Attempt {
  rows: GroupRow[] | null;
  truncated: boolean;
  error: string | null;
}

/** Not fatal: a failed group read still leaves every account listed with its embedded primary group. */
async function readGroups(system: SystemHandle, limit: number): Promise<Attempt> {
  try {
    // One row past the bound says the system held more. No `order_by`: it would
    // decide which groups a truncated listing holds, and no field ranks them.
    const groups = await firstValueFrom(
      // Inlined: hoisted to a `const`, the options widen and rows become `Partial<Entry>`.
      system.client.api.query('group.query', [], { limit: limit + 1 }),
    );
    return {
      rows: groups.slice(0, limit).map((group) => ({
        id: group.id,
        gid: group.gid,
        name: textOrNull(group.name),
        local: group.local,
      })),
      truncated: groups.length > limit,
      error: null,
    };
  } catch (reason) {
    return { rows: null, truncated: false, error: errorText(reason) };
  }
}

function reference(id: number, listing: Map<number, GroupRow>): GroupReference {
  const listed = listing.get(id);
  return { id, gid: listed?.gid ?? null, name: listed?.name ?? null };
}

/**
 * The listing is preferred field by field, so a group is named as the auxiliary
 * memberships name it; the embedded record is the fallback where the listing
 * failed or lacks the group. (unconfirmed) The embedded record's `gid` and
 * `name` keys are untyped; a wrong guess costs a null, not a wrong group.
 */
function primaryGroup(
  record: Record<string, unknown>,
  listing: Map<number, GroupRow>,
): GroupReference {
  const id = numberOrNull(record['id']);
  const listed = id === null ? undefined : listing.get(id);
  return {
    id,
    gid: listed?.gid ?? numberOrNull(record['gid']),
    name: listed?.name ?? textOrNull(record['name']),
  };
}

/** Lenient: a misread bound only changes how many rows come back, and the bound applied is returned. */
function accountLimit(raw: unknown): number {
  return effectiveLimit(raw, DEFAULT_LIMIT, MAX_LIMIT);
}

export const usersList: ReadOnlyTool = {
  name: 'users_list',
  description:
    'Every user account the system knows, local and directory-provided, with ' +
    'the groups each belongs to, and the groups themselves. `username`, `uid` ' +
    'and `full_name` identify the account, and `full_name` is null where none ' +
    "is set. `id` is the middleware's own record id and `uid` the POSIX user " +
    'id: DIFFERENT NUMBERS, and neither follows the other — `id` is what group ' +
    'membership is expressed in and what `user_set_locked` takes, and `uid` is ' +
    'what a file on disk is owned by. ' +
    '`local` is whether the account is defined on this system, and FALSE MEANS ' +
    'THE ACCOUNT COMES FROM A DIRECTORY SERVICE — Active Directory or LDAP — ' +
    'rather than that it is disabled or missing. `shell` is the login shell, ' +
    'null where the system reported none, which is usual for a directory ' +
    'account. `locked` is whether the account is locked, which is understood to ' +
    'bar logging in with a password (unconfirmed) — `user_set_locked` says what ' +
    'a lock has not been shown to stop — and ' +
    'is null where the system reported no value, WHICH IS NOT THE SAME AS ' +
    'UNLOCKED. `smb` is whether the account has SMB access turned on, which is ' +
    'what lets it connect to SMB shares with its password; it is the setting ' +
    'the TrueNAS web UI calls SMB User, and a share still admits only the ' +
    'accounts its ACLs name — `share_access` with `account` weighs one share. ' +
    '`password_disabled` is whether password login is disabled for the ' +
    'account: TRUE MEANS NO PASSWORD SIGNS IN TO IT, by SMB or otherwise, ' +
    'though an SSH key may still. Each of the two is null where the system ' +
    'reported no value, WHICH IS NOT THE SAME AS FALSE. ' +
    '`primary_group` is the group the account owns new files as, and ' +
    '`auxiliary_groups` the other groups it is a member of. Each is reported ' +
    'as `id`, `gid` and `name`, where `id` is the group record the account ' +
    'named. For an auxiliary group the other two come from `groups`, and are ' +
    'null where that id answers to no group there — one id naming a group this ' +
    'listing does not hold, or every id when the groups could not be read at ' +
    'all. THAT IS A MEMBERSHIP THAT COULD NOT BE PLACED, never one that is ' +
    'not there. The primary group is the one the account record carries whole, ' +
    'so its `gid` and `name` are taken from `groups` and EACH FALLS BACK, ' +
    'SEPARATELY, to that embedded record wherever the listing holds no value ' +
    'for it — a group in `groups` with no name still reports the name its ' +
    'account record gave. The primary group can therefore be named where an ' +
    'auxiliary membership of the same id could not be, and all three of its ' +
    'fields are null only where the account record named nothing readable. ' +
    '`auxiliary_groups` is ' +
    'null where the system reported no membership at all, which is not the ' +
    'empty list it reports for an account belonging to no group beyond its ' +
    'primary one. `groups` is every group the system knows, each with its ' +
    '`id`, its `gid`, its `name` and whether it is `local` in the same sense a ' +
    'user is; it is null, with `groups_error` naming what the system said, ' +
    'where the groups could not be read, and an empty list with `groups_error` ' +
    'null where they were read and there are none. NO PASSWORD HASH, SSH KEY, ' +
    'TWO-FACTOR SECRET OR OTHER CREDENTIAL MATERIAL IS RETURNED BY THIS TOOL ' +
    'under any circumstances: only the fields named here are returned, ' +
    'whatever else a later TrueNAS release adds to an account record. This is ' +
    'the account listing rather than live state — it does not say who is ' +
    'logged in — and it does not report what an account is permitted to do: ' +
    'who may reach a share is `share_access`, and which groups hold which ' +
    'ADMINISTRATIVE ROLES is `privileges_list`. A privilege is granted to a ' +
    'GROUP AND NEVER TO AN ACCOUNT, so what a named account may administer is ' +
    'this tool read together with that one — the memberships here, the roles ' +
    'there. BOTH LISTS ARE BOUNDED: `users` ' +
    'holds at most `limit` accounts and `groups` at most `limit` groups — 100 ' +
    'by default and 1000 at most, and the `limit` returned is the bound ' +
    'actually applied. `users_truncated` and `groups_truncated` are true where ' +
    'the system holds more than were returned, which a system joined to a ' +
    'directory service usually does. Which accounts or groups a truncated list ' +
    "holds is the system's own choice, so it is evidence about the entries it " +
    'names and about nothing else: IT CANNOT SHOW THAT AN ACCOUNT IS ABSENT. ' +
    'While `groups_truncated` is true, a null `gid` and `name` on a membership ' +
    'may mean only that its group fell outside the bound rather than that the ' +
    'id answers to no group on the system. Raise `limit` until both are false, ' +
    'and only then read either list as everything that exists.',
  inputSchema: {
    type: 'object',
    properties: {
      limit: {
        type: 'number',
        minimum: 1,
        maximum: 1000,
        default: 100,
        description:
          'Return at most this many accounts, and at most this many groups. ' +
          'Default 100, maximum 1000.',
      },
    },
  },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }, args) {
    const limit = accountLimit(args['limit']);
    // Only the account read may fail the tool.
    const [users, groups] = await Promise.all([
      firstValueFrom(system.client.api.query('user.query', [], { limit: limit + 1 })),
      readGroups(system, limit),
    ]);

    const listing = new Map((groups.rows ?? []).map((group) => [group.id, group]));

    return {
      users: users.slice(0, limit).map((user) => ({
        id: user.id,
        username: user.username,
        uid: user.uid,
        full_name: textOrNull(user.full_name),
        local: user.local,
        shell: textOrNull(user.shell),
        // Null, never false: an unreported value is not the setting being off.
        locked: user.locked ?? null,
        smb: booleanOrNull(user.smb),
        password_disabled: booleanOrNull(user.password_disabled),
        primary_group: primaryGroup(user.group, listing),
        auxiliary_groups:
          user.groups === undefined ? null : user.groups.map((id) => reference(id, listing)),
      })),
      users_truncated: users.length > limit,
      groups: groups.rows,
      groups_truncated: groups.truncated,
      groups_error: groups.error,
      limit,
    };
  },
};

interface DirectoryConfig {
  enabled: boolean;
  domain: string | null;
  server_urls: string[] | null;
  kerberos_realm: string | null;
  credential_type: string | null;
}

interface ConfigAttempt {
  values: DirectoryConfig | null;
  error: string | null;
}

/**
 * Not fatal: `directoryservices.status` answers whether the join works on its own.
 * `credential` embeds the bind secret (`password`, `bindpw`); only its
 * `credential_type` is read, which names how the system binds, never with what.
 */
async function readConfig(system: SystemHandle): Promise<ConfigAttempt> {
  try {
    const entry = await firstValueFrom(system.client.api.call('directoryservices.config'));
    // The union has no discriminant, so each field is narrowed by its own presence.
    const configuration = entry.configuration ?? null;
    return {
      values: {
        enabled: entry.enable,
        domain:
          configuration !== null && 'domain' in configuration
            ? textOrNull(configuration.domain)
            : null,
        server_urls:
          configuration !== null && 'server_urls' in configuration
            ? configuration.server_urls
            : null,
        kerberos_realm: textOrNull(entry.kerberos_realm),
        credential_type: entry.credential?.credential_type ?? null,
      },
      error: null,
    };
  } catch (reason) {
    return { values: null, error: errorText(reason) };
  }
}

export const directoryServicesStatus: ReadOnlyTool = {
  name: 'directory_services_status',
  description:
    'Whether this system is joined to a directory service — Active Directory, ' +
    'IPA or LDAP — and whether that join is currently working. `service_type` ' +
    'is which one is configured, and NULL MEANS NONE IS: a system with no ' +
    'directory service is the ordinary case and is not a failure. `status` is ' +
    'the live state of the join, one of `HEALTHY` (joined and working), ' +
    '`FAULTED` (configured and NOT working), `JOINING` or `LEAVING` (a join or ' +
    'a departure is in progress), and `DISABLED` (no directory service is in ' +
    'effect, which is what a system with none configured reports as well as ' +
    'one that is configured and switched off — `service_type` is what tells ' +
    'those two apart); it is null where the system reported no state, WHICH ' +
    'IS NOT THE SAME AS HEALTHY. So "no directory service" is `service_type` ' +
    'null, and ' +
    '"a directory service that is not working" is `service_type` set with ' +
    '`status` `FAULTED` — the two never have to be told apart by reading ' +
    'prose. `status_message` is what the system said about that state, which ' +
    'is where the reason for a `FAULTED` join appears, and is null where it ' +
    'said nothing. `enabled` is whether the configured service is switched on, ' +
    'which is the setting rather than the state: a service can be enabled and ' +
    '`FAULTED` at the same time. `domain` is the Active Directory or IPA ' +
    'domain, and IS NULL FOR AN LDAP SERVICE, WHICH HAS NO DOMAIN — an LDAP ' +
    'directory is identified by `server_urls` instead, which is in turn null ' +
    'for Active Directory and IPA. `kerberos_realm` is the realm the join ' +
    'authenticates against, null where none is set. `credential_type` names ' +
    'HOW the system binds — a Kerberos user or principal, an anonymous, plain ' +
    'or certificate LDAP bind — and is null where no credential is ' +
    'configured. NO PASSWORD, BIND PASSWORD, KEYTAB OR CERTIFICATE IS ' +
    'RETURNED BY THIS TOOL under any circumstances: only the fields named here ' +
    'are returned, whatever else a later TrueNAS release adds to the ' +
    'configuration. `config_error` names what the system said when the ' +
    'configuration could not be read at all, and WHILE IT IS NON-NULL ' +
    '`enabled`, `domain`, `server_urls`, `kerberos_realm` and ' +
    '`credential_type` ARE ALL NULL BECAUSE THEY COULD NOT BE READ, not ' +
    'because they are unset — `service_type`, `status` and `status_message` ' +
    'come from a separate read and are unaffected. This tool reports the join; ' +
    'it does not join, leave or reconfigure anything, and it does not list the ' +
    'accounts the directory provides — that is `users_list`.',
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    const [status, config] = await Promise.all([
      firstValueFrom(system.client.api.call('directoryservices.status')),
      readConfig(system),
    ]);

    return {
      service_type: status.type,
      status: status.status ?? null,
      status_message: textOrNull(status.status_msg),
      enabled: config.values?.enabled ?? null,
      domain: config.values?.domain ?? null,
      server_urls: config.values?.server_urls ?? null,
      kerberos_realm: config.values?.kerberos_realm ?? null,
      credential_type: config.values?.credential_type ?? null,
      config_error: config.error,
    };
  },
};

type PrivilegeRow = QueryEntity<ApiSurface['call'], 'privilege.query'>;

interface ResolvedGroup {
  id: number | null;
  gid: number | null;
  name: string | null;
  local: boolean | null;
  builtin: boolean | null;
  sid: string | null;
}

interface UnmappedGroup {
  gid: number | null;
  sid: string | null;
}

/**
 * One allowlist per arm rather than a flattened row: an unmapped entry's `gid`
 * is what the privilege asked for and did not get, a resolved one's is a fact
 * about a group that exists.
 */
interface PrivilegeGroup {
  kind: 'RESOLVED' | 'UNMAPPED' | 'UNREADABLE';
  group: ResolvedGroup | null;
  unmapped: UnmappedGroup | null;
}

/**
 * Only an explicit null `builtin_name` means operator-defined; `textOrNull`
 * would also answer null for a value that is neither a name nor null.
 */
function operatorDefined(value: unknown): boolean | null {
  if (value === null) return true;
  return textOrNull(value) === null ? null : false;
}

/** Unreadable entries are kept: a shorter list understates who holds the privilege. */
function privilegeGroups(value: unknown): PrivilegeGroup[] | null {
  if (!Array.isArray(value)) return null;
  return value.map(privilegeGroup);
}

/**
 * An explicit null `group` is the unmapped arm, the client union's
 * discriminant. Any other record is read as resolved, even without `group`,
 * which is only a legacy alias for the name.
 */
function privilegeGroup(entry: unknown): PrivilegeGroup {
  const record = recordOrNull(entry);
  if (record === null) return { kind: 'UNREADABLE', group: null, unmapped: null };
  if (record['group'] === null) {
    return {
      kind: 'UNMAPPED',
      group: null,
      unmapped: { gid: numberOrNull(record['gid']), sid: textOrNull(record['sid']) },
    };
  }
  return {
    kind: 'RESOLVED',
    group: {
      id: numberOrNull(record['id']),
      gid: numberOrNull(record['gid']),
      name: textOrNull(record['name']),
      local: booleanOrNull(record['local']),
      builtin: booleanOrNull(record['builtin']),
      sid: textOrNull(record['sid']),
    },
    unmapped: null,
  };
}

export const privilegesList: ReadOnlyTool = {
  name: 'privileges_list',
  description:
    'Which groups hold which administrative roles on this system, and which of ' +
    'those grant web shell access. A privilege is granted to a GROUP AND NEVER ' +
    'TO A USER, so an account holds one by being a member of a group named ' +
    'here; who belongs to which group is `users_list`. `web_shell` IS THE ' +
    'FIELD TO READ FIRST: it is whether the privilege grants the web shell, ' +
    'which is a command line on the system and a different order of authority ' +
    'from any read role. It is null where the system reported no value, WHICH ' +
    'IS NOT THE SAME AS FALSE — a privilege whose shell access could not be ' +
    'read has not been shown to grant none. `name` is what the privilege is ' +
    "called and `id` the middleware's own record id; each is null where the " +
    'system reported no readable value for it. `builtin_name` is the name of ' +
    'the stock privilege this is, null BOTH where the system named none and ' +
    'where it reported something that could not be read as a name, ' +
    'and `operator_defined` is what tells those apart: TRUE where the system ' +
    'reported no stock name, so somebody created this privilege on this ' +
    "system, FALSE where it is one of the system's own, and NULL where the " +
    'field could not be read as either. An operator-defined privilege is the ' +
    'more interesting case, because nothing outside this system decided what ' +
    'it grants. `roles` are the administrative roles the privilege confers, by ' +
    'name, and `roles_reported` is whether the privilege carried that field at ' +
    'all; THE TWO ARE READ TOGETHER. `roles_reported` false with `roles` null ' +
    'is a TrueNAS version that does not report roles here. `roles_reported` ' +
    'true with `roles` an empty list is a privilege that confers no role. ' +
    '`roles_reported` true with `roles` null is a field that was there and ' +
    'would not read as a list of names — either it was not a list at all, or ' +
    'one of its names could not be read, AND THOSE TWO ARE NOT TOLD APART. ' +
    'THE WHOLE LIST IS NULLED WHERE ANY ONE NAME COULD NOT BE READ, ' +
    'deliberately, because a role list one name short says the group holds ' +
    'less authority than it does and that is a claim this tool will not make. ' +
    '`local_groups` are the groups defined on this system that hold the ' +
    'privilege and `ds_groups` those from a directory service — Active ' +
    'Directory or LDAP. Either is null where the system reported no list at ' +
    'all, which is NOT the empty list it reports for a privilege granted to no ' +
    'group of that kind. NOTHING IS EVER DROPPED FROM EITHER LIST, so its ' +
    'length is how many entries the system sent. `kind` says which of three an ' +
    'entry is. `RESOLVED` is a group the system resolved, and its `group` ' +
    'holds `id`, `gid`, `name`, whether the group is `local` in the same sense ' +
    'a user is, whether it is `builtin`, and its `sid`. EACH OF THOSE SIX IS ' +
    'NULL WHERE THE SYSTEM REPORTED NO READABLE VALUE FOR IT, so a `RESOLVED` ' +
    'entry whose `name` is null is a group the system resolved and did not ' +
    'name — `kind` is what separates that from an entry that resolved to ' +
    'nothing, and a null field never means the entry failed to resolve. ' +
    '`UNMAPPED` is a group the system could NOT name: `group` is null and ' +
    '`unmapped` holds the `gid` or `sid` the privilege named, either of which ' +
    'may itself be null. THAT IS A FINDING RATHER THAN A GAP IN THIS TOOL — ' +
    'in `ds_groups` it usually means a directory group that no longer ' +
    'resolves, so the privilege is held by something the system can no longer ' +
    'identify. `UNREADABLE` is an entry that was not a record at all, with ' +
    'both `group` and `unmapped` null. ONLY THE FIELDS NAMED HERE ARE RETURNED ' +
    'from an embedded group record, whatever else a later TrueNAS release adds ' +
    "to one: a group's own roles, its member accounts and its sudo command " +
    'lists are not reported, and the roles reported here are the ' +
    "PRIVILEGE's. Membership is `users_list`. This tool reports the role " +
    'landscape of the system; it does not say which of these privileges the ' +
    'credential it is running as holds, and it creates, edits and deletes ' +
    'nothing.',
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    // Unbounded: privileges are operator-written configuration, a handful even on a joined system.
    const privileges = await firstValueFrom(system.client.api.query('privilege.query'));

    return {
      privileges: privileges.map((privilege: PrivilegeRow) => ({
        id: numberOrNull(privilege.id),
        name: textOrNull(privilege.name),
        builtin_name: textOrNull(privilege.builtin_name),
        operator_defined: operatorDefined(privilege.builtin_name),
        web_shell: booleanOrNull(privilege.web_shell),
        // `hasOwn`, not `in`, which walks the prototype. Separates a version
        // that omits `roles` from a list that would not read; both null `roles`.
        roles_reported: Object.hasOwn(privilege, 'roles'),
        // Strict: a role dropped silently understates what the group may do.
        roles: strictTextList(privilege.roles),
        local_groups: privilegeGroups(privilege.local_groups),
        ds_groups: privilegeGroups(privilege.ds_groups),
      })),
    };
  },
};

function passwordRefused(username: string | null): string {
  return (
    'the account is always created with password login disabled and no password. A password ' +
    'is a secret, tool arguments are recorded verbatim in the audit trail, and setting one is ' +
    'not something this catalog does. Create the account without a password; then a person sets one. ' +
    webUiSentence(passwordStep(username))
  );
}

const SCOPE_REFUSED = "out of this tool's scope";

/**
 * Groups still by name. Fixed key order, from what was passed only: this is
 * what the confirmation token binds. `smb` is absent and `home_create` kept only
 * where true, so equivalent spellings normalize to one.
 */
interface UserCreateArgs {
  username: string;
  full_name: string;
  email?: string;
  group: string;
  groups: string[];
  home?: string;
  home_create?: true;
  shell?: string;
  sshpubkey?: string;
}

function requiredText(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (value === undefined) throw new Error(`"${key}" is required`);
  if (textOrNull(value) === null) throw new Error(`"${key}" must be a non-empty string`);
  return value as string;
}

function uniqueNames(value: unknown, key: string, what: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((name) => textOrNull(name) === null)) {
    throw new Error(`"${key}" must be a list of ${what}`);
  }
  const names = value as string[];
  const repeated = names.find((name, index) => names.indexOf(name) !== index);
  if (repeated !== undefined) throw new Error(`"${key}" names "${repeated}" more than once`);
  return names;
}

function parseUserCreate(args: Record<string, unknown>): UserCreateArgs {
  const named = textOrNull(args['username']);
  refuseArgs(
    args,
    ['password', 'random_password', 'password_disabled', 'ssh_password_enabled'],
    passwordRefused(named),
  );
  refuseArgs(
    args,
    [
      'sudo_commands',
      'sudo_commands_nopasswd',
      'uid',
      'userns_idmap',
      'group_create',
      'home_mode',
      'locked',
    ],
    SCOPE_REFUSED,
  );
  const smb = args['smb'];
  if (smb !== undefined) {
    if (typeof smb !== 'boolean') throw new Error('"smb" must be a boolean');
    if (smb) {
      throw new Error(
        '"smb" may only be false: SMB authenticates with a password hash, and this tool ' +
          'creates the account with password login disabled and no password. Create the account ' +
          `without it; then a person turns SMB access on. ${webUiSentence(smbAccessStep(named))}`,
      );
    }
  }
  const parsed: UserCreateArgs = {
    username: requiredText(args, 'username'),
    full_name: requiredText(args, 'full_name'),
    group: '',
    groups: [],
  };
  if (args['email'] !== undefined) parsed.email = requiredText(args, 'email');
  parsed.group = requiredText(args, 'group');
  parsed.groups = uniqueNames(args['groups'], 'groups', 'group names');
  if (parsed.groups.includes(parsed.group)) {
    throw new Error(
      `"${parsed.group}" is named as the primary group and again in "groups": name it once, as "group"`,
    );
  }
  Object.assign(parsed, parseHome(args));
  if (args['shell'] !== undefined) parsed.shell = requiredText(args, 'shell');
  if (args['sshpubkey'] !== undefined) parsed.sshpubkey = requiredText(args, 'sshpubkey');
  return parsed;
}

function parseHome(args: Record<string, unknown>): { home?: string; home_create?: true } {
  const parsed: { home?: string; home_create?: true } = {};
  const home = args['home'];
  if (home !== undefined) {
    parsed.home = plainPathArg(home, 'home', '/mnt/tank/homes');
  }
  const homeCreate = args['home_create'];
  if (homeCreate !== undefined) {
    if (typeof homeCreate !== 'boolean') throw new Error('"home_create" must be a boolean');
    if (homeCreate) {
      if (parsed.home === undefined) {
        throw new Error('"home_create" needs "home", the directory the home directory is made in');
      }
      parsed.home_create = true;
    }
  }
  return parsed;
}

interface MemberGroup {
  name: string;
  id: number;
  gid: number;
}

function groupText(group: MemberGroup): string {
  return `"${group.name}" (id ${group.id}, gid ${group.gid})`;
}

/**
 * Matched on the response by name: a dropped filter returns the whole table.
 * A failed read refuses, since the approver would otherwise see ids they cannot
 * check. Refuses a non-local group, and one carrying sudo commands (or an
 * unreadable sudo list), since that membership is administrative authority.
 * A group in `held` is exempt: the account is in it already.
 */
async function resolveGroups(
  ctx: ToolContext,
  names: string[],
  held: ReadonlySet<number> = new Set(),
  nothing = 'no account is created in them',
): Promise<MemberGroup[]> {
  if (names.length === 0) return [];
  let rows: unknown;
  try {
    rows = await firstValueFrom(ctx.system.client.api.query('group.query', [['name', 'in', names]]));
  } catch (reason) {
    throw new Error(`The groups named could not be read (group.query failed: ${errorText(reason)}), so ${nothing}`);
  }
  if (!Array.isArray(rows)) {
    throw new Error(`The groups named could not be read (group.query did not answer with a list), so ${nothing}`);
  }
  const records = rows.map((row) => recordOrNull(row));
  return names.map((name) => {
    const matches = records.filter(
      (row): row is Record<string, unknown> => row !== null && textOrNull(row['name']) === name,
    );
    if (matches.length === 0) {
      throw new Error(
        `No group named "${name}" on this system — \`users_list\` reports every group by name, ` +
          'and this tool creates none',
      );
    }
    if (matches.length > 1) {
      throw new Error(`${matches.length} groups are named "${name}", so which one is meant cannot be told`);
    }
    const [row] = matches;
    const id = numberOrNull(row['id']);
    const gid = numberOrNull(row['gid']);
    if (id === null || gid === null) {
      throw new Error(`Group "${name}" is listed with no id or gid this tool could read, so no account is put in it`);
    }
    if (row['local'] !== true) {
      throw new Error(
        `Group "${name}" is not reported as a local group, and this tool puts a local account ` +
          'in local groups only',
      );
    }
    if (held.has(id)) return { name, id, gid };
    for (const key of ['sudo_commands', 'sudo_commands_nopasswd']) {
      if (row[key] === undefined) continue;
      const commands = strictTextList(row[key]);
      if (commands === null) {
        throw new Error(
          `Group "${name}"'s ${key} could not be read, so whether membership grants sudo cannot ` +
            'be ruled out, and no account is put in it',
        );
      }
      if (commands.length > 0) {
        throw new Error(
          `Group "${name}" grants sudo commands (${key}), which makes membership administrative ` +
            'authority, and this tool puts no account in such a group',
        );
      }
    }
    return { name, id, gid };
  });
}

/**
 * An account in a privileged group holds its roles from the moment it exists,
 * so the catalog refuses rather than creating administrators on an approval.
 * Only `local_groups` is read, since only local groups are accepted. Matching
 * on `gid` OR `id` refuses more, the safe direction; anything unreadable refuses.
 */
async function refusePrivilegedGroups(
  ctx: ToolContext,
  groups: MemberGroup[],
  nothing = 'no account is created',
): Promise<void> {
  const where = '`privileges_list` reports which groups hold which roles';
  let rows: unknown;
  try {
    rows = await firstValueFrom(ctx.system.client.api.query('privilege.query'));
  } catch (reason) {
    throw new Error(
      `Which groups hold a privilege could not be read (privilege.query failed: ` +
        `${errorText(reason)}), so ${nothing} — ${where}`,
    );
  }
  if (!Array.isArray(rows)) {
    throw new Error(
      'Which groups hold a privilege could not be read (privilege.query did not answer with a ' +
        `list), so ${nothing} — ${where}`,
    );
  }
  for (const row of rows) {
    const privilege = recordOrNull(row);
    const label =
      textOrNull(privilege?.['name']) ?? `with id ${numberOrNull(privilege?.['id']) ?? 'unread'}`;
    const entries = privilege?.['local_groups'];
    if (privilege === null || !Array.isArray(entries)) {
      throw new Error(
        `Privilege "${label}" could not be read as granting to any list of local groups, so ` +
          `whether it covers a group named cannot be ruled out, and ${nothing} — ${where}`,
      );
    }
    for (const entry of entries) {
      const held = recordOrNull(entry);
      const gid = numberOrNull(held?.['gid']);
      const id = numberOrNull(held?.['id']);
      if (gid === null && id === null) {
        throw new Error(
          `Privilege "${label}" names a local group this tool could not read, so it may be a ` +
            `group named here, and ${nothing} — ${where}`,
        );
      }
      const match = groups.find((group) => group.gid === gid || group.id === id);
      if (match !== undefined) {
        throw new Error(
          `Group "${match.name}" holds privilege "${label}", so an account in it would hold ` +
            "that privilege's administrative roles, and this tool puts no account in a " +
            `privileged group — ${where}`,
        );
      }
    }
  }
}

interface NameCheck {
  read: () => Promise<unknown>;
  method: 'user.query' | 'group.query';
  field: 'username' | 'name';
  number: 'uid' | 'gid';
  noun: 'account' | 'group';
}

/**
 * Plan-time only, so not a step. A failed read is stated rather than refusing:
 * the middleware is where a duplicate is finally refused.
 */
async function nameSentence(check: NameCheck, name: string): Promise<string> {
  const article = check.noun === 'account' ? 'an' : 'a';
  const unread = (why: string) =>
    ` Whether ${article} ${check.noun} named "${name}" already exists could not be read (${check.method} ${why}).`;
  let rows: unknown;
  try {
    rows = await check.read();
  } catch (reason) {
    return unread(`failed: ${errorText(reason)}`);
  }
  if (!Array.isArray(rows)) return unread('did not answer with a list');
  const clash = rows
    .map((row) => recordOrNull(row))
    .find((row) => row !== null && textOrNull(row[check.field]) === name);
  if (clash !== undefined && clash !== null) {
    throw new Error(
      `${article === 'an' ? 'An' : 'A'} ${check.noun} named "${name}" already exists on this system (id ` +
        `${numberOrNull(clash['id']) ?? 'unread'}, ${check.number} ` +
        `${numberOrNull(clash[check.number]) ?? 'unread'}) — \`users_list\` reports it`,
    );
  }
  return ` No ${check.noun} named "${name}" exists on this system now.`;
}

function usernameSentence(ctx: ToolContext, username: string): Promise<string> {
  return nameSentence(
    {
      read: () => firstValueFrom(ctx.system.client.api.query('user.query', [['username', '=', username]])),
      method: 'user.query',
      field: 'username',
      number: 'uid',
      noun: 'account',
    },
    username,
  );
}

function loginSentence(parsed: UserCreateArgs): string {
  const unset = 'Setting a password is not something this catalog does.';
  if (parsed.sshpubkey !== undefined) {
    return (
      ' The account has NO PASSWORD and cannot log in with one. It can log in over SSH with ' +
      'the public key given, where the SSH service is running and admits it — which is not ' +
      `read here. ${unset}`
    );
  }
  return (
    ' The account has NO PASSWORD AND NO SSH KEY, so NOBODY CAN LOG IN TO IT until a person sets ' +
    `one. That is the ordinary outcome of this tool, not a failure. ${unset} ` +
    webUiSentence(passwordStep(parsed.username))
  );
}

/** From what `user.create` is always sent, so the plan and the result agree. */
function shareConnection(username: string): string {
  return (
    'THE ACCOUNT CANNOT CONNECT TO SMB SHARES YET: its create is sent with no password and with ' +
    'SMB access off (smb false), and a person has to set a password and turn SMB access on for it. ' +
    `This catalog does neither. ${webUiSentence(smbAccessStep(username))}`
  );
}

function userCreateCard(parsed: UserCreateArgs): { summary: string; caution: string } {
  const { username } = parsed;
  return parsed.sshpubkey === undefined
    ? {
        summary: `Create user ${username}, with no password yet`,
        caution: `${username} can't sign in until a password is set, or use shares until SMB access is also turned on`,
      }
    : {
        summary: `Create user ${username}, with an SSH key and no password yet`,
        caution:
          `${username} can sign in only with the SSH key, and can't use shares until a password is set ` +
          'and SMB access is turned on',
      };
}

function homeSentence(parsed: UserCreateArgs): string {
  if (parsed.home === undefined) return '';
  if (parsed.home_create === true) {
    return (
      ` A home directory for the account is CREATED in "${parsed.home}", on whatever dataset ` +
      'that path is in; whether the system names it after the user inside that path is ' +
      '(unconfirmed), so the path actually used is read back into the result.'
    );
  }
  return (
    ` Home directory "${parsed.home}" is recorded for the account; nothing is created there ` +
    'and whether it exists is not checked here.'
  );
}

function userDefaultsSentence(parsed: UserCreateArgs): string {
  const unsent = (['email', 'home', 'shell'] as const).filter((key) => parsed[key] === undefined);
  if (unsent.length === 0) return '';
  return ` Not sent, and so left to the system's defaults, which are not read here: ${unsent.join(', ')}.`;
}

function userCreateRequest(parsed: UserCreateArgs, primary: MemberGroup, auxiliary: MemberGroup[]) {
  return {
    username: parsed.username,
    full_name: parsed.full_name,
    ...(parsed.email === undefined ? {} : { email: parsed.email }),
    group: primary.id,
    groups: auxiliary.map((group) => group.id),
    group_create: false,
    password_disabled: true,
    // Sent explicitly: the middleware defaults SMB on and refuses it beside a
    // disabled password (read from its source, not this surface).
    smb: false,
    ...(parsed.home === undefined ? {} : { home: parsed.home }),
    ...(parsed.home_create === undefined ? {} : { home_create: parsed.home_create }),
    ...(parsed.shell === undefined ? {} : { shell: parsed.shell }),
    ...(parsed.sshpubkey === undefined ? {} : { sshpubkey: parsed.sshpubkey }),
  };
}

function allGroupNames(parsed: UserCreateArgs): string[] {
  return [parsed.group, ...parsed.groups];
}

/**
 * Named, never trimmed: the row carries `unixhash`, `smbhash` and a generated
 * `password`, and a tool result reaches the model and its transcript.
 */
interface CreatedUser {
  id: number | null;
  uid: number | null;
  username: string | null;
  full_name: string | null;
  email: string | null;
  primary_group: number | null;
  groups: number[] | null;
  home: string | null;
  shell: string | null;
  password_disabled: boolean | null;
  smb: boolean | null;
  locked: boolean | null;
}

function createdUser(row: Record<string, unknown>): CreatedUser {
  return {
    id: numberOrNull(row['id']),
    uid: numberOrNull(row['uid']),
    username: textOrNull(row['username']),
    full_name: textOrNull(row['full_name']),
    email: textOrNull(row['email']),
    primary_group: numberOrNull(recordOrNull(row['group'])?.['id']),
    groups: idList(row['groups']),
    home: textOrNull(row['home']),
    shell: textOrNull(row['shell']),
    password_disabled: booleanOrNull(row['password_disabled']),
    smb: booleanOrNull(row['smb']),
    locked: booleanOrNull(row['locked']),
  };
}

/** Order-independent, for `agreement`, which compares scalars. */
function membershipToken(ids: number[] | null): string | null {
  return ids === null ? null : JSON.stringify([...ids].sort((a, b) => a - b));
}

const USER_CREATE_GUIDANCE =
  '`requested` is exactly what was sent, with the groups as the ids they ' +
  'resolved to when the call was made. `user` is the created account read back ' +
  'off the response the create itself answered with — never copied from the ' +
  'request — or null where that response was not a record. Its fields are `id`, ' +
  "the middleware's record id; `uid`, the POSIX user id; `username`; " +
  '`full_name`; `email`; `primary_group`, the record id of the group it owns new ' +
  'files as; `groups`, the record ids of its other groups, null where the list ' +
  'was absent or any entry of it could not be read; `home`, which is the path ' +
  'the system actually stored and may differ from the one sent where a home ' +
  'directory was created; `shell`; `password_disabled`; `smb`; and `locked`. ' +
  'Each is null where the response stated no value this tool could read. NO ' +
  'PASSWORD HASH, GENERATED PASSWORD OR SSH KEY IS RETURNED. `confirmed` is ' +
  'whether `user` holds the username, full name, primary group, other groups, ' +
  'disabled password and SMB setting that were sent: true is the system reporting ' +
  'back what was asked for; FALSE IS NOT A SUCCESS — the call did not reject and ' +
  'at least one of those was stored as something else; and null is a response in ' +
  'which one could not be read back and none read back as different. A null ' +
  '`user` means nothing here establishes that an account was created, and is ' +
  'not evidence that none was — `users_list` shows what the system now holds. ' +
  '`share_connection` says, on every result, that the account cannot connect to ' +
  'SMB shares yet and that a password and SMB access are set for it in the ' +
  'TrueNAS web UI; it states what was sent, not something read back. `web_ui` is ' +
  'that step on its own, on every result: `page`, the web UI page as its menu ' +
  'names it; `path`, the path on the system that opens it with this account ' +
  'selected, for a link to the host the web UI is reached on; `item`, the account by the username sent; and `action`, what the ' +
  "person does there. The page and path are read from TrueNAS's current " +
  'source and not from the system, and an earlier release may lay them out ' +
  'differently. NO PASSWORD IS ASKED FOR OR TAKEN: the person sets it there.';

export const userCreate: MutatingTool = {
  name: 'user_create',
  description:
    'Creates one local user account on this TrueNAS system, with NO PASSWORD, in ' +
    'groups that already exist. Two-phase: called without a confirmation_token it ' +
    'returns a plan for user approval; called with one it creates the account. ' +
    '`username`, `full_name` and `group`, the primary group, are required; ' +
    '`groups`, `email`, `home` with `home_create`, `shell` and `sshpubkey` are ' +
    'optional. Groups are named, as `users_list` reports them, and resolved to the ' +
    'ids the system holds them under; a name no local group has fails the plan, ' +
    'naming it, and this tool creates no group. THE ACCOUNT IS ALWAYS CREATED WITH ' +
    'PASSWORD LOGIN DISABLED: `password` and `random_password` are refused, because ' +
    'a password is a secret and tool arguments and results are recorded verbatim ' +
    'in the audit trail. With no `sshpubkey` NOBODY CAN LOG IN TO THE ACCOUNT ' +
    'until a person sets a password or key in the TrueNAS web UI, and the plan ' +
    'says so and names the page. ' +
    '`smb` accepts only false and false is always sent, since SMB authenticates ' +
    'with a password hash. A GROUP THAT HOLDS A PRIVILEGE IS REFUSED, naming the ' +
    'group and the privilege, as is a group granting sudo commands: membership in ' +
    'either is administrative authority, and `privileges_list` is where which ' +
    'groups hold which roles is read. Both checks are made when the plan is made ' +
    'and again when the account is created, and nothing is created if either ' +
    'fails then. `sudo_commands`, `uid` and `group_create` are refused. A username ' +
    'an existing account already has fails the plan, naming it. ' +
    'WHICH GROUPS GIVE ACCESS TO SHARED FOLDERS: a share admits the accounts and ' +
    'groups its dataset ACL and its share ACL name, and no others, so A GROUP MADE ' +
    'FOR THE PERSON IS ADMITTED BY NO EXISTING SHARE until an ACL names it. Shares ' +
    "and datasets made with TrueNAS's SMB presets are understood to admit the local " +
    'group `builtin_users` (unconfirmed), so an account meant to reach one is ' +
    'usually given `builtin_users` in `groups`; `share_access` with `account` ' +
    'says whether one share admits a named account. An administrative group — ' +
    'one holding a privilege, such as `builtin_administrators` — gives ' +
    'ADMINISTRATIVE RIGHTS AND NO ACCESS TO FILES by itself, and is refused here ' +
    'anyway. NO GROUP IS ADDED THAT IS NOT NAMED: TrueNAS is understood to put an ' +
    'account with SMB access in `builtin_users` on its own (unconfirmed), and this ' +
    'tool, which sends smb false, adds nothing. ' +
    'THE NEW ACCOUNT CANNOT CONNECT TO SMB SHARES until a person sets a password ' +
    'and turns SMB access on for it in the TrueNAS web UI; the plan and the ' +
    'result both say so and name the page and the account, and so does a ' +
    'refused `password` or `smb` true. ' +
    '`destructiveness` is `reversible`, but NO TOOL IN THIS CATALOG DELETES A ' +
    'USER: undoing this means deleting the account outside this catalog, and ' +
    'the most this catalog can do is lock it with `user_set_locked`.',
  resultGuidance: USER_CREATE_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      username: { type: 'string', description: 'The login name of the new account.' },
      full_name: { type: 'string', description: "The account holder's full name." },
      group: {
        type: 'string',
        description:
          'The name of the existing local group the account owns new files as, as ' +
          '`users_list` reports it.',
      },
      groups: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional; names of further existing local groups the account is a member of.',
      },
      email: { type: 'string', description: 'Optional; the account holder\'s email address.' },
      home: {
        type: 'string',
        description: 'Optional; the absolute path recorded as the home directory, or made in with `home_create`.',
      },
      home_create: {
        type: 'boolean',
        description: 'Optional, and only with `home`; true creates a home directory for the account in that path.',
      },
      shell: { type: 'string', description: 'Optional; the login shell, e.g. "/usr/bin/bash".' },
      smb: {
        type: 'boolean',
        enum: [false],
        description: 'Optional, and only false, which is what is sent either way.',
      },
      sshpubkey: {
        type: 'string',
        description: 'Optional; an SSH PUBLIC key the account may log in with. Never a private key.',
      },
    },
    required: ['username', 'full_name', 'group'],
  },
  requiredRole: Role.Full,
  mutating: true,
  destructiveness: 'reversible',
  normalizeArgs(rawArgs) {
    return { ...parseUserCreate(rawArgs) };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const parsed = parseUserCreate(rawArgs);
    const names = allGroupNames(parsed);
    const [primary, ...auxiliary] = await resolveGroups(ctx, names);
    await refusePrivilegedGroups(ctx, [primary, ...auxiliary]);
    const clash = await usernameSentence(ctx, parsed.username);
    const memberships =
      auxiliary.length === 0
        ? 'and in no other group'
        : `and also in ${plural(auxiliary.length, 'group')} ${auxiliary.map(groupText).join(', ')}`;
    return [
      {
        method: 'group.query',
        params: [[['name', 'in', names]], {}],
        description:
          `Look up ${plural(names.length, 'group')} by name, to send the ids the system holds ` +
          `them under — ${[primary, ...auxiliary].map(groupText).join(', ')} when this plan was ` +
          'made. Changes nothing. If any of them is not listed, not local, or grants sudo ' +
          'commands when this runs, nothing is created.',
        summary: `Look up the ${names.length === 1 ? 'group' : 'groups'} ${parsed.username} goes in`,
        kind: 'check',
      },
      {
        method: 'privilege.query',
        params: [[], {}],
        description:
          'Read every privilege, to refuse the create if a group named above holds one — ' +
          'none did when this plan was made. Changes nothing. If one does when this runs, ' +
          'nothing is created.',
        summary: `Check none of those groups gives ${parsed.username} admin rights`,
        kind: 'check',
      },
      {
        method: 'user.create',
        params: [userCreateRequest(parsed, primary, auxiliary)],
        description:
          `Create local user "${parsed.username}", full name ${JSON.stringify(parsed.full_name)}` +
          `${parsed.email === undefined ? '' : `, email ${JSON.stringify(parsed.email)}`}, with ` +
          `primary group ${groupText(primary)} ${memberships}. Password login is disabled ` +
          '(password_disabled true) and SMB access is off (smb false); no group is created ' +
          `(group_create false).${loginSentence(parsed)}${homeSentence(parsed)}` +
          `${parsed.shell === undefined ? '' : ` Login shell ${JSON.stringify(parsed.shell)}.`}` +
          `${userDefaultsSentence(parsed)} No group named holds a privilege or grants sudo ` +
          `commands.${clash} ${shareConnection(parsed.username)}`,
        ...userCreateCard(parsed),
        kind: 'change',
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const parsed = parseUserCreate(rawArgs);
    // Re-resolved: the token binds the names, not the plan. A group gone or
    // privileged since refuses here, before anything is created.
    const [primary, ...auxiliary] = await resolveGroups(ctx, allGroupNames(parsed));
    await refusePrivilegedGroups(ctx, [primary, ...auxiliary]);
    const requested = userCreateRequest(parsed, primary, auxiliary);
    const created: unknown = await firstValueFrom(
      ctx.system.client.api.call('user.create', [requested]),
    );
    const held = recordOrNull(created);
    const user = held === null ? null : createdUser(held);
    return {
      requested,
      user,
      confirmed:
        user === null
          ? null
          : agreement(
              {
                username: requested.username,
                full_name: requested.full_name,
                primary_group: requested.group,
                groups: membershipToken(requested.groups),
                password_disabled: true,
                smb: false,
              },
              {
                username: user.username,
                full_name: user.full_name,
                primary_group: user.primary_group,
                groups: membershipToken(user.groups),
                password_disabled: user.password_disabled,
                smb: user.smb,
              },
            ),
      share_connection: shareConnection(parsed.username),
      web_ui: smbAccessStep(parsed.username),
    };
  },
};

function parseUserSetLocked(args: Record<string, unknown>): { id: number; locked: boolean } {
  // Strict: a coerced `"false"` would lock an account the caller asked to unlock.
  const id = accountId(args);
  const locked = args['locked'];
  if (typeof locked !== 'boolean') throw new Error('"locked" is required and must be a boolean');
  return { id, locked };
}

function accountId(args: Record<string, unknown>): number {
  return requiredId(args['id'], ": the account's `id` as `users_list` reports it");
}

/** The filter is bandwidth; {@link rowWithId} checks the id on the response. */
function readAccount(ctx: ToolContext, id: number): Promise<unknown> {
  return firstValueFrom(ctx.system.client.api.query('user.query', [['id', '=', id]]));
}

function accountText(row: Record<string, unknown>, id: number): string {
  const username = textOrNull(row['username']);
  const fullName = textOrNull(row['full_name']);
  return (
    `${username === null ? `username ${NONE_REPORTED}` : `"${username}"`} ` +
    `(full name ${fullName === null ? NONE_REPORTED : JSON.stringify(fullName)}, id ${id})`
  );
}

async function targetAccount(
  ctx: ToolContext,
  id: number,
  nothing = 'nothing is planned',
): Promise<Record<string, unknown>> {
  let rows: unknown;
  try {
    rows = await readAccount(ctx, id);
  } catch (reason) {
    throw new Error(`The account with id ${id} could not be read (user.query failed: ${errorText(reason)}), so ${nothing}`);
  }
  const row = rowWithId(rows, id);
  if (row === null) {
    throw new Error(
      `No user account with id ${id} on this system — \`users_list\` reports each account's ` +
        '`id`, which is the record id and not the `uid`',
    );
  }
  return row;
}

/** An unreadable `builtin` or `immutable` refuses too: it has not been ruled out. */
function refuseProtectedAccount(row: Record<string, unknown>, label: string, verb = 'lock or unlock'): void {
  if (row['local'] !== true) {
    throw new Error(
      `Account ${label} is not reported as a local account, and this tool does not ${verb} it — ` +
        'a directory-service account is managed in its directory',
    );
  }
  for (const field of ['builtin', 'immutable'] as const) {
    const value = booleanOrNull(row[field]);
    if (value === true) {
      throw new Error(`Account ${label} is ${field} (${field} true), and this tool does not ${verb} it`);
    }
    if (value === null) {
      throw new Error(
        `Account ${label}'s ${field} could not be read, so whether it is ${field} cannot be ruled ` +
          `out, and this tool does not ${verb} it`,
      );
    }
  }
}

/**
 * Refused rather than warned about: whether a lock ends the session in use is
 * (unconfirmed), and if it does nothing here could unlock it again.
 */
async function refuseOwnAccount(ctx: ToolContext, row: Record<string, unknown>, label: string): Promise<void> {
  const unread = (why: string) =>
    new Error(
      `Which account this catalog is signed in as could not be read (${why}), so locking ` +
        `${label} cannot be ruled out as locking the catalog out of this system, and the account is not locked`,
    );
  if (await signedInAs(ctx, row, unread)) {
    throw new Error(
      `Account ${label} is the account this catalog is signed in to this system as (auth.me), and ` +
        'the catalog will not lock its own account: whether a lock ends the session it is using is ' +
        '(unconfirmed), and if it did, nothing here could unlock it again',
    );
  }
}

/**
 * `auth.me` names no record id, so this matches username OR uid; matching more
 * refuses more. A failed read or no user named throws `unread`'s error.
 */
async function signedInAs(
  ctx: ToolContext,
  row: Record<string, unknown>,
  unread: (why: string) => Error,
): Promise<boolean> {
  let me: unknown;
  try {
    me = await firstValueFrom(ctx.system.client.api.call('auth.me'));
  } catch (reason) {
    throw unread(`auth.me failed: ${errorText(reason)}`);
  }
  const session = recordOrNull(me);
  const name = textOrNull(session?.['pw_name']);
  const uid = numberOrNull(session?.['pw_uid']);
  if (name === null && uid === null) throw unread('auth.me named no user');
  return (
    (name !== null && name === textOrNull(row['username'])) ||
    (uid !== null && uid === numberOrNull(row['uid']))
  );
}

/**
 * Failures are stated, never "holds none": a shorter list says the account
 * holds less authority. An entry matches on `id` against every group, or on
 * `gid` against the primary group's.
 */
function privilegeSentence(read: PrivilegeRead, row: Record<string, unknown>, locked: boolean): string {
  const where = '`privileges_list` reports which groups hold which roles.';
  const primary = recordOrNull(row['group']);
  const primaryId = numberOrNull(primary?.['id']);
  const primaryGid = numberOrNull(primary?.['gid']);
  // An absent list cannot rule a privilege out.
  const auxiliary = idList(row['groups']);
  let partial = primaryId === null || auxiliary === null;
  const ids = [...(primaryId === null ? [] : [primaryId]), ...(auxiliary ?? [])];
  if ('error' in read) return ` Whether its groups hold a privilege could not be read (${read.error}); ${where}`;
  const held: string[] = [];
  for (const entry of read.rows) {
    const privilege = recordOrNull(entry);
    const groups = privilege?.['local_groups'];
    if (privilege === null || !Array.isArray(groups)) {
      partial = true;
      continue;
    }
    const label =
      textOrNull(privilege['name']) ?? `with id ${numberOrNull(privilege['id']) ?? 'unread'}`;
    const holds = groups.some((group) => {
      const record = recordOrNull(group);
      const id = numberOrNull(record?.['id']);
      const gid = numberOrNull(record?.['gid']);
      if (id === null && gid === null) partial = true;
      return (id !== null && ids.includes(id)) || (gid !== null && gid === primaryGid);
    });
    if (holds) held.push(`"${label}"`);
  }
  const caveat = partial
    ? ' Not every group or privilege could be read, so others may be held too.'
    : '';
  if (held.length === 0) {
    return partial
      ? ` Whether its groups hold a privilege could not be read in full, so this plan does not say they hold none; ${where}`
      : ' None of its groups holds a privilege.';
  }
  const effect = locked
    ? 'Locking it is understood to bar password login to an account holding that administrative ' +
      'access (unconfirmed); ITS API KEYS AND OPEN SESSIONS MAY KEEP IT.'
    : 'Unlocking it is understood to restore password login to an account holding that ' +
      'administrative access (unconfirmed).';
  return ` Its groups hold ${plural(held.length, 'privilege')} ${held.join(', ')}. ${effect}${caveat}`;
}

function lockSentence(current: boolean | null, target: boolean): string {
  if (current === null) return 'Whether it is locked now could not be read, so this may change nothing.';
  if (current === target) {
    return `It is already ${current ? 'locked' : 'unlocked'}, so this changes nothing and is not an error.`;
  }
  return `It is ${current ? 'locked' : 'unlocked'}, so this will ${target ? 'lock' : 'unlock'} it.`;
}

function apiKeyCount(row: Record<string, unknown> | null): number | null {
  const keys = idList(row?.['api_keys']);
  return keys === null ? null : keys.length;
}

/** Shared by the description and the plan, so neither can promise more than the other. */
const LOCK_REACH =
  'A lock is understood to bar the account from logging in with a password (unconfirmed). ' +
  "WHETHER IT REVOKES THE ACCOUNT'S API KEYS OR ENDS ITS OPEN SESSIONS IS NOT ESTABLISHED, and " +
  'this tool does neither: a locked account\'s existing API keys and sessions have not been ' +
  'shown to stop working.';

const asLocked = (account: Record<string, unknown>) => ({ ...account, locked: true });

const LOCK_REFUSED = 'The account is not locked';

/** One read made twice, so it is listed once. */
const LOCK_READ =
  'Read this system\'s user account by id, to repeat the checks below when the lock is sent, and ' +
  'again immediately before the call to report whether it was already locked. Changes nothing.';

/** The checks a lock makes again in `execute`, before the call. */
function lockCheckSteps(): PlanStep[] {
  return [
    {
      method: 'auth.me',
      params: [],
      description:
        'Read which account this catalog is signed in as. If it is this one, or cannot be read, ' +
        'nothing is locked. Changes nothing.',
    },
    {
      method: 'privilege.query',
      params: [[], {}],
      description: 'Read every privilege, to find the groups holding the FULL_ADMIN role. Changes nothing.',
    },
    {
      method: 'user.query',
      params: [[['local', '=', true]], {}],
      description:
        'Read every local account. If none but this one is then found able to administer the system, ' +
        'and everything was read, or if this read or the one before fails, nothing is locked. Changes nothing.',
    },
  ];
}

const USER_SET_LOCKED_GUIDANCE =
  '`requested_locked` is what was asked for. `previously_locked` is the ' +
  "account's lock state as read immediately before the call. " +
  '`resulting_locked` is the state read back off the response the update ' +
  'itself answered with, which is the updated account. `changed` is true where ' +
  'those two disagree and false where they are the same, WHICH IS TWO OUTCOMES ' +
  'AND NOT ONE: either the account was already in the requested state, or the ' +
  'call did not apply and left it in the other one. `confirmed` is what tells ' +
  'those two apart, and `changed` must not be read without it. ALL THREE OF ' +
  '`previously_locked`, `resulting_locked` AND `changed` ARE NULL WHERE THE ' +
  'STATE BEHIND THEM COULD NOT BE ESTABLISHED, WHICH IS NOT "NOTHING CHANGED", ' +
  'and `changed` is null whenever either of the other two is. `confirmed` is ' +
  'whether `resulting_locked` is what was requested: true is the system ' +
  'reporting back the state that was asked for, FALSE IS NOT A SUCCESS — the ' +
  'call did not reject and the account is not in the requested state — and ' +
  'null is a response that stated no `locked` this tool could read. `lookup` ' +
  'says what the read before the call did: `FOUND`, `NOT_FOUND` (no account ' +
  'with that id was listed — it was deleted between the plan and the ' +
  'confirmation) or `UNREADABLE`, with `lookup_error` naming why; `FOUND` ' +
  'beside a null `previously_locked` is an account that stated no `locked` ' +
  'this tool could read. THE UPDATE IS ATTEMPTED IN ALL THREE CASES, because ' +
  'what runs must be what was approved. A lock first reads the account once ' +
  'more to repeat its checks and fails where it cannot, so on a lock the last ' +
  'two arise only where the later read fails. `api_key_count` is how many API keys ' +
  'the updated account has, off the same response, and null where that list ' +
  'could not be read: A LOCK HAS NOT BEEN SHOWN TO STOP THEM WORKING, so a ' +
  'non-zero count beside `resulting_locked: true` is access that may well ' +
  'remain. No password hash, generated password or SSH key is returned.';

export const userSetLocked: MutatingTool = {
  name: 'user_set_locked',
  description:
    'Locks or unlocks one local user account on this TrueNAS system, and ' +
    'changes nothing else about it. Two-phase: called without a ' +
    'confirmation_token it returns a plan for user approval; called with one it ' +
    "sends the lock. `id` is the account's `id` as `users_list` reports it — " +
    "the middleware's record id, NOT the `uid`. `locked` is the state to move " +
    'it to, true or false, and is required: there is no toggle. ONLY THE ' +
    '`locked` FIELD IS SENT. ' +
    LOCK_REACH +
    ' Revoking API keys, ending sessions, disabling the password or SSH login ' +
    'and deleting the account are not done by any tool here. THE PLAN FAILS ' +
    '— naming why — for an id `users_list` does not report, compared on the ' +
    'response; for an account that is not local, which is disabled in its ' +
    'directory; for a `builtin` or `immutable` account, naming which; and, when ' +
    'locking, FOR THE ACCOUNT THIS CATALOG IS ITSELF SIGNED IN AS (`auth.me`), ' +
    'since whether a lock ends the session in use is (unconfirmed) and nothing ' +
    'could unlock it afterwards. Where whether the account is builtin, ' +
    'immutable or the catalog\'s own cannot be read, the plan fails rather than ' +
    'guessing. A LOCK AFTER WHICH NO ACCOUNT CAN ADMINISTER THE SYSTEM IS ' +
    'REFUSED: one that is local, unlocked, has password login and is in a ' +
    'group holding FULL_ADMIN. Where that cannot be read in full the plan says ' +
    'so plainly. The own-account and administrator checks are made again when ' +
    'the lock is sent. The plan names the account, its API key count and every ' +
    'privilege its groups hold. LOCKING AN ACCOUNT ALREADY LOCKED, ' +
    'OR UNLOCKING ONE ALREADY UNLOCKED, IS NOT AN ERROR, and the result says ' +
    'which happened. `destructiveness` is `reversible`: the call with `locked` ' +
    'flipped is the inverse.',
  resultGuidance: USER_SET_LOCKED_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      id: {
        type: 'integer',
        description:
          "The account's `id` as `users_list` reports it, on the system being targeted. " +
          'Not the `uid`.',
      },
      locked: {
        type: 'boolean',
        description: 'The state to move the account to: true locks it, false unlocks it. Required — this is not a toggle.',
      },
    },
    required: ['id', 'locked'],
  },
  requiredRole: Role.Full,
  mutating: true,
  destructiveness: 'reversible',
  // An id means a different account on every system.
  singleSystem: true,
  normalizeArgs(rawArgs) {
    return { ...parseUserSetLocked(rawArgs) };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const { id, locked } = parseUserSetLocked(rawArgs);
    const row = await targetAccount(ctx, id);
    const label = accountText(row, id);
    refuseProtectedAccount(row, label);
    if (locked) await refuseOwnAccount(ctx, row, label);
    const read = await readPrivileges(ctx);
    const remaining = locked ? refuseLockout(await lockout(ctx, id, asLocked, read), label, LOCK_REFUSED) : null;
    const privileges = privilegeSentence(read, row, locked);
    const keys = apiKeyCount(row);
    const keyText =
      keys === null
        ? ' How many API keys it has could not be read.'
        : ` It has ${plural(keys, 'API key')}.`;
    return [
      locked ? { ...readStep('user.query', 'user account', id), description: LOCK_READ } : readStep('user.query', 'user account', id),
      ...(locked ? lockCheckSteps() : []),
      {
        method: 'user.update',
        params: [id, { locked }],
        description:
          `${locked ? 'Lock' : 'Unlock'} local user ${label}. Only the locked flag is sent. ` +
          `${lockSentence(booleanOrNull(row['locked']), locked)}${keyText}` +
          `${locked ? ` ${LOCK_REACH}` : ''}${privileges}${remaining === null ? '' : lockoutSentence(remaining)}`,
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const { id, locked } = parseUserSetLocked(rawArgs);
    if (locked) {
      // Re-checked: the token binds the id, not what the plan read. A refusal, not a branch.
      const row = await targetAccount(ctx, id, 'the account is not locked');
      const label = accountText(row, id);
      await refuseOwnAccount(ctx, row, label);
      refuseLockout(await lockout(ctx, id, asLocked), label, LOCK_REFUSED, true);
    }
    // Kept so the API key count comes off the same response as the outcome.
    let updated: unknown = null;
    const outcome = await switchOutcome(
      () => readAccount(ctx, id),
      async () => (updated = await firstValueFrom(ctx.system.client.api.call('user.update', [id, { locked }]))),
      id,
      locked,
      'locked',
    );
    return {
      id,
      requested_locked: locked,
      ...outcome,
      api_key_count: apiKeyCount(recordOrNull(updated)),
    };
  },
};

const SUDO_REFUSED =
  'a group granting sudo commands makes every member an administrator, and this catalog creates ' +
  'no administrative authority';

/** Members still by username, in fixed key order for the token. `smb` is always sent, so always present. */
interface GroupCreateArgs {
  name: string;
  users: string[];
  smb: boolean;
}

function parseGroupCreate(args: Record<string, unknown>): GroupCreateArgs {
  refuseArgs(args, ['sudo_commands', 'sudo_commands_nopasswd'], SUDO_REFUSED);
  refuseArgs(args, ['gid', 'userns_idmap', 'allow_duplicate_gid'], SCOPE_REFUSED);
  const smb = args['smb'];
  if (smb !== undefined && typeof smb !== 'boolean') throw new Error('"smb" must be a boolean');
  return {
    name: requiredText(args, 'name'),
    users: uniqueNames(args['users'], 'users', 'usernames'),
    smb: smb ?? false,
  };
}

interface Member {
  username: string;
  id: number;
  uid: number | null;
}

function memberText(member: Member): string {
  return `"${member.username}" (id ${member.id}, uid ${member.uid ?? 'unread'})`;
}

function readMembers(ctx: ToolContext, names: string[]): Promise<unknown> {
  return firstValueFrom(ctx.system.client.api.query('user.query', [['username', 'in', names]]));
}

/**
 * Matched on the response by username; a failed read refuses. Only a non-local
 * account is refused: a new group carries no authority to hand anyone, which
 * refusing `sudo_commands` keeps true.
 */
async function resolveMembers(ctx: ToolContext, names: string[]): Promise<Member[]> {
  if (names.length === 0) return [];
  let rows: unknown;
  try {
    rows = await readMembers(ctx, names);
  } catch (reason) {
    throw new Error(
      `The accounts named could not be read (user.query failed: ${errorText(reason)}), so no group ` +
        'is created with them',
    );
  }
  if (!Array.isArray(rows)) {
    throw new Error(
      'The accounts named could not be read (user.query did not answer with a list), so no group ' +
        'is created with them',
    );
  }
  const records = rows.map((row) => recordOrNull(row));
  return names.map((username) => {
    const matches = records.filter(
      (row): row is Record<string, unknown> => row !== null && textOrNull(row['username']) === username,
    );
    if (matches.length === 0) {
      throw new Error(
        `No account named "${username}" on this system — \`users_list\` reports every account by ` +
          'username, and this tool creates none',
      );
    }
    if (matches.length > 1) {
      throw new Error(`${matches.length} accounts are named "${username}", so which one is meant cannot be told`);
    }
    const [row] = matches;
    const id = numberOrNull(row['id']);
    if (id === null) {
      throw new Error(`Account "${username}" is listed with no id this tool could read, so it is not made a member`);
    }
    if (row['local'] !== true) {
      throw new Error(
        `Account "${username}" is not reported as a local account, and this tool makes local ` +
          'accounts members only',
      );
    }
    return { username, id, uid: numberOrNull(row['uid']) };
  });
}

function groupNameSentence(ctx: ToolContext, name: string): Promise<string> {
  return nameSentence(
    {
      read: () => firstValueFrom(ctx.system.client.api.query('group.query', [['name', '=', name]])),
      method: 'group.query',
      field: 'name',
      number: 'gid',
      noun: 'group',
    },
    name,
  );
}

/**
 * A privilege naming a gid no group holds is UNMAPPED; a new group the system
 * gives that gid inherits its roles. Plan-time only; a failure is stated, and
 * the result's `roles` is where it is established.
 */
async function unmappedGidSentence(ctx: ToolContext): Promise<string> {
  const after = " The result's `roles` says what the created group holds.";
  const unread = (why: string) =>
    ` Whether any privilege names a gid no group holds, which a new group given that gid would ` +
    `inherit, could not be read (${why}).${after}`;
  let rows: unknown;
  try {
    rows = await firstValueFrom(ctx.system.client.api.query('privilege.query'));
  } catch (reason) {
    return unread(`privilege.query failed: ${errorText(reason)}`);
  }
  if (!Array.isArray(rows)) return unread('privilege.query did not answer with a list');
  const named: string[] = [];
  let partial = false;
  for (const entry of rows) {
    const privilege = recordOrNull(entry);
    const groups = privilege?.['local_groups'];
    if (privilege === null || !Array.isArray(groups)) {
      partial = true;
      continue;
    }
    const label = textOrNull(privilege['name']) ?? `with id ${numberOrNull(privilege['id']) ?? 'unread'}`;
    for (const group of groups) {
      const held = recordOrNull(group);
      if (held === null) partial = true;
      else if (held['group'] === null) named.push(`gid ${numberOrNull(held['gid']) ?? 'unread'} (privilege "${label}")`);
    }
  }
  const caveat = partial ? ' Not every privilege could be read, so there may be others.' : '';
  if (named.length === 0) {
    return partial
      ? ` Not every privilege could be read, so whether one names a gid the new group could be given is not established.${after}`
      : ' No privilege names a local gid that no group holds.';
  }
  return (
    ` Privileges name ${named.join(', ')}, which no group on this system holds now: A GROUP GIVEN ` +
    "ONE OF THOSE GIDS WOULD HOLD THAT PRIVILEGE'S ROLES, and the gid is the system's to choose." +
    `${caveat}${after}`
  );
}

function groupCreateRequest(parsed: GroupCreateArgs, members: Member[]) {
  return { name: parsed.name, users: members.map((member) => member.id), smb: parsed.smb };
}

/** Written once for the plan step and the call. */
function createdGroupFilter(name: string): [['name', '=', string]] {
  return [['name', '=', name]];
}

interface CreatedGroup {
  id: number | null;
  gid: number | null;
  name: string | null;
  local: boolean | null;
  smb: boolean | null;
  users: number[] | null;
  roles: string[] | null;
}

function createdGroup(row: Record<string, unknown>): CreatedGroup {
  return {
    id: numberOrNull(row['id']),
    gid: numberOrNull(row['gid']),
    name: textOrNull(row['name']),
    local: booleanOrNull(row['local']),
    smb: booleanOrNull(row['smb']),
    users: idList(row['users']),
    // Strict: a role list one name short says the group holds less.
    roles: strictTextList(row['roles']),
  };
}

/** Read back by name and matched on the id the create answered with. */
async function readCreatedGroup(
  ctx: ToolContext,
  name: string,
  id: number | null,
): Promise<{ group: CreatedGroup | null; read_error: string | null }> {
  let rows: unknown;
  try {
    rows = await firstValueFrom(ctx.system.client.api.query('group.query', createdGroupFilter(name)));
  } catch (reason) {
    return { group: null, read_error: errorText(reason) };
  }
  const row = id === null ? null : rowWithId(rows, id);
  return { group: row === null ? null : createdGroup(row), read_error: null };
}

const GROUP_CREATE_GUIDANCE =
  '`requested` is exactly what was sent, with the members as the account ids ' +
  'they resolved to when the call was made. `group_id` is the record id the ' +
  'create answered with, null where it answered with nothing this tool could ' +
  'read as one. `group` is the created group READ BACK from the system after ' +
  'the create, by its name and matched on that id — never copied from the ' +
  "request. Its fields are `id`, the middleware's record id, which is what " +
  "`users_list` reports an account's memberships in; `gid`, the POSIX group " +
  'id the system chose, which is what a file on disk is owned by; `name`; ' +
  '`local`; `smb`; `users`, the record ids of its members, null where the list ' +
  'was absent or any entry could not be read; and `roles`, the administrative ' +
  'roles the group holds through a privilege, null where any could not be ' +
  'read. A NON-EMPTY `roles` IS A GROUP THAT WAS GIVEN A GID A PRIVILEGE ' +
  'ALREADY NAMED, and its members hold those roles — `privileges_list` names ' +
  'the privilege. Each field is null where the system stated no value this ' +
  'tool could read. `group` is null in three cases: `read_error` set is the ' +
  'read failing; with it null, `group_id` null is a create that named no id ' +
  'to match, and `group_id` set is a read that listed no group with that id ' +
  'under that name. NONE OF THE THREE IS EVIDENCE THAT NO GROUP WAS CREATED — ' +
  '`users_list` shows what the system now holds. `confirmed` is whether ' +
  '`group` holds the name, SMB setting and members that were sent: true is the ' +
  'system reporting back what was asked for; FALSE IS NOT A SUCCESS — the call ' +
  'did not reject and at least one of those was stored as something else; and ' +
  'null is a `group` that is null or in which one could not be read back and ' +
  'none read back as different.';

export const groupCreate: MutatingTool = {
  name: 'group_create',
  description:
    'Creates one local group on this TrueNAS system, optionally with existing ' +
    'local accounts as members and optionally available to SMB. Two-phase: ' +
    'called without a confirmation_token it returns a plan for user approval; ' +
    'called with one it creates the group. `name` is required; `users` and ' +
    '`smb` are optional. Members are named by username, as `users_list` reports ' +
    'them, and resolved to the ids the system holds them under; a username no ' +
    'local account has fails the plan, naming it, and this tool creates no ' +
    'account. `smb` is false unless given and is always sent: true makes the ' +
    'group available for SMB, so it can be named in SMB share permissions, and ' +
    'grants it access to no share by itself. `sudo_commands` and ' +
    '`sudo_commands_nopasswd` ARE REFUSED, because a group granting sudo makes ' +
    'every member an administrator; `gid` and `userns_idmap` are refused too, ' +
    'so THE SYSTEM CHOOSES THE GID and the result reports it. A privilege is ' +
    'granted to a group by gid, so where the system gives the new group a gid ' +
    'a privilege already names, the group holds that privilege: the plan names ' +
    'every such gid, and the result reads back the roles the group holds. ' +
    'Whether file permissions still naming a gid that a deleted group held ' +
    'apply to a new group given it is likewise not ruled out (unconfirmed). ' +
    'The members are resolved again when the group is created, and nothing is ' +
    'created if one is then gone or not local. A name an existing group already ' +
    'has fails the plan, naming it. `destructiveness` is `reversible`, but NO ' +
    'TOOL IN THIS CATALOG DELETES A GROUP: undoing this means deleting the ' +
    'group outside this catalog. `user_create` can put a new account in the ' +
    'group once it exists.',
  resultGuidance: GROUP_CREATE_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'The name of the new group.' },
      users: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional; usernames of existing local accounts to make members, as `users_list` reports them.',
      },
      smb: {
        type: 'boolean',
        default: false,
        description: 'Optional; true makes the group available for SMB share permissions. False when omitted.',
      },
    },
    required: ['name'],
  },
  requiredRole: Role.Full,
  mutating: true,
  destructiveness: 'reversible',
  normalizeArgs(rawArgs) {
    return { ...parseGroupCreate(rawArgs) };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const parsed = parseGroupCreate(rawArgs);
    const members = await resolveMembers(ctx, parsed.users);
    const clash = await groupNameSentence(ctx, parsed.name);
    const inherited = await unmappedGidSentence(ctx);
    const membership =
      members.length === 0
        ? 'with no members'
        : `with ${plural(members.length, 'member')} ${members.map(memberText).join(', ')}`;
    const lookup: PlanStep[] =
      members.length === 0
        ? []
        : [
            {
              method: 'user.query',
              params: [[['username', 'in', parsed.users]], {}],
              description:
                `Look up ${plural(members.length, 'account')} by username, to send the ids the ` +
                `system holds them under — ${members.map(memberText).join(', ')} when this plan ` +
                'was made. Changes nothing. If any of them is not listed or not local when this ' +
                'runs, nothing is created.',
            },
          ];
    return [
      ...lookup,
      {
        method: 'group.create',
        params: [groupCreateRequest(parsed, members)],
        description:
          `Create local group "${parsed.name}" ${membership}. ` +
          (parsed.smb
            ? 'SMB is ON (smb true): the group can be named in SMB share permissions, and is given access to no share by this.'
            : 'SMB is off (smb false).') +
          ' No gid is sent, so the system chooses it, and no sudo commands are granted.' +
          `${clash}${inherited}`,
      },
      {
        method: 'group.query',
        params: [createdGroupFilter(parsed.name), {}],
        description:
          `Read the group named "${parsed.name}" back after the create, to report the gid the ` +
          'system gave it and the roles it holds. Changes nothing, and runs whatever the create ' +
          'answered.',
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const parsed = parseGroupCreate(rawArgs);
    // Re-resolved: the token binds the usernames, not the plan.
    const members = await resolveMembers(ctx, parsed.users);
    const requested = groupCreateRequest(parsed, members);
    const answer: unknown = await firstValueFrom(ctx.system.client.api.call('group.create', [requested]));
    // Declared a bare id; a record carrying one is read too.
    const groupId = numberOrNull(answer) ?? numberOrNull(recordOrNull(answer)?.['id']);
    const { group, read_error } = await readCreatedGroup(ctx, parsed.name, groupId);
    return {
      requested,
      group_id: groupId,
      group,
      read_error,
      confirmed:
        group === null
          ? null
          : agreement(
              { name: requested.name, smb: requested.smb, users: membershipToken(requested.users) },
              { name: group.name, smb: group.smb, users: membershipToken(group.users) },
            ),
    };
  },
};

/** These refusals precede reading the account, so it is named by id, not username. */
function refusedAccount(args: Record<string, unknown>): AccountRef {
  const id = args['id'];
  return typeof id === 'number' && Number.isInteger(id) ? { id } : null;
}

function credentialRefused(account: AccountRef): string {
  return (
    'passwords, SSH keys and other credentials are never set or changed by this tool. A credential ' +
    `is a secret, and tool arguments are recorded verbatim in the audit trail. ${webUiSentence(passwordStep(account))}`
  );
}

function smbOnRefused(account: AccountRef): string {
  return (
    '"smb" may only be false: TrueNAS turns SMB access on for an account only together with a new ' +
    `password, and this tool sets none. ${webUiSentence(smbAccessStep(account))}`
  );
}

const UPDATE_REFUSED = 'the account is not changed';

/**
 * Groups still by name, in fixed key order for the token. `groups` is the
 * complete new auxiliary set, so an empty list removes every one.
 */
interface UserUpdateArgs {
  id: number;
  full_name?: string;
  shell?: string;
  home?: string;
  home_create?: true;
  groups?: string[];
  smb?: false;
}

const UPDATE_FIELDS = ['full_name', 'shell', 'home', 'groups', 'smb'] as const;

function parseUserUpdate(args: Record<string, unknown>): UserUpdateArgs {
  refuseArgs(
    args,
    ['password', 'random_password', 'password_disabled', 'ssh_password_enabled', 'sshpubkey'],
    credentialRefused(refusedAccount(args)),
  );
  refuseArgs(args, ['locked'], '`user_set_locked` locks and unlocks an account');
  refuseArgs(
    args,
    ['username', 'uid', 'group', 'email', 'sudo_commands', 'sudo_commands_nopasswd', 'userns_idmap', 'home_mode'],
    SCOPE_REFUSED,
  );
  const parsed: UserUpdateArgs = { id: accountId(args) };
  if (args['full_name'] !== undefined) parsed.full_name = requiredText(args, 'full_name');
  if (args['shell'] !== undefined) parsed.shell = requiredText(args, 'shell');
  Object.assign(parsed, parseHome(args));
  if (args['groups'] !== undefined) parsed.groups = uniqueNames(args['groups'], 'groups', 'group names');
  const smb = args['smb'];
  if (smb !== undefined) {
    if (typeof smb !== 'boolean') throw new Error('"smb" must be a boolean');
    if (smb) throw new Error(smbOnRefused(refusedAccount(args)));
    parsed.smb = false;
  }
  if (UPDATE_FIELDS.every((key) => parsed[key] === undefined)) {
    throw new Error('Name at least one of "full_name", "shell", "home", "groups" or "smb" to change');
  }
  return parsed;
}

function userUpdateRequest(parsed: UserUpdateArgs, groups: MemberGroup[]) {
  return {
    ...(parsed.full_name === undefined ? {} : { full_name: parsed.full_name }),
    ...(parsed.shell === undefined ? {} : { shell: parsed.shell }),
    ...(parsed.home === undefined ? {} : { home: parsed.home }),
    ...(parsed.home_create === undefined ? {} : { home_create: parsed.home_create }),
    ...(parsed.groups === undefined ? {} : { groups: groups.map((group) => group.id) }),
    ...(parsed.smb === undefined ? {} : { smb: parsed.smb }),
  };
}

/**
 * Removing a group could take away the authority the catalog is using, with
 * nothing here able to give it back. Made at plan time and again in `execute`.
 */
async function refuseOwnGroups(ctx: ToolContext, row: Record<string, unknown>, label: string): Promise<void> {
  const unread = (why: string) =>
    new Error(
      `Which account this catalog is signed in as could not be read (${why}), so changing the groups ` +
        `of ${label} cannot be ruled out as removing the catalog's own authority, and the account is not changed`,
    );
  if (await signedInAs(ctx, row, unread)) {
    throw new Error(
      `Account ${label} is the account this catalog is signed in to this system as (auth.me), and the ` +
        'catalog will not change its own groups: removing one could take away the authority it is ' +
        'using, and nothing here could give it back',
    );
  }
}

/** Plan-time only; a failure is stated and the ids are still named. */
async function heldGroupNames(ctx: ToolContext, ids: number[]): Promise<Map<number, string> | string> {
  if (ids.length === 0) return new Map();
  let rows: unknown;
  try {
    rows = await firstValueFrom(ctx.system.client.api.query('group.query', [['id', 'in', ids]]));
  } catch (reason) {
    return `group.query failed: ${errorText(reason)}`;
  }
  if (!Array.isArray(rows)) return 'group.query did not answer with a list';
  const names = new Map<number, string>();
  for (const row of rows) {
    const record = recordOrNull(row);
    const id = numberOrNull(record?.['id']);
    const name = textOrNull(record?.['name']);
    if (id !== null && name !== null && ids.includes(id)) names.set(id, name);
  }
  return names;
}

function heldGroupText(id: number, names: Map<number, string> | string): string {
  const name = typeof names === 'string' ? undefined : names.get(id);
  return name === undefined ? `id ${id} (name not read)` : `"${name}" (id ${id})`;
}

function groupListText(texts: string[]): string {
  return texts.length === 0 ? 'no group beyond its primary one' : texts.join(', ');
}

/** By the path's last part. Whether the web UI or API also checks the shell is (unconfirmed). */
const NO_LOGIN_SHELLS = new Set(['nologin', 'false']);

function shellChange(now: unknown, next: string): string {
  const line = fieldChange('Login shell', now, next);
  if (!NO_LOGIN_SHELLS.has(next.split('/').pop() ?? '')) return line;
  return (
    `${line} THIS SHELL DISABLES THE ACCOUNT'S LOGIN at the console and over SSH. Whether it also ` +
    'stops web UI or API sign-in is (unconfirmed).'
  );
}

function fieldChange(field: string, now: unknown, next: string): string {
  if (typeof now !== 'string') return ` ${field}: not readable now; set to ${JSON.stringify(next)}.`;
  if (now === next) return ` ${field}: already ${JSON.stringify(next)}, so unchanged.`;
  return ` ${field}: ${JSON.stringify(now)} → ${JSON.stringify(next)}.`;
}

/** What the middleware stores for an account with no home directory. */
const NO_HOME = '/var/empty';

/** The copy of a moved home is read from the middleware's `user.update`, not checked live. */
function homeChange(parsed: UserUpdateArgs, now: unknown): string {
  if (parsed.home === undefined) return '';
  const target =
    parsed.home_create === true
      ? `a new directory CREATED inside "${parsed.home}", which TrueNAS names after the user — the result reads back the path stored`
      : `"${parsed.home}", recorded as it is; nothing is created there and whether it exists is not checked here`;
  const current = typeof now === 'string' ? JSON.stringify(now) : 'not readable now';
  let copy: string;
  if (typeof now !== 'string') {
    copy = 'Whether the old home is copied could not be told, since it could not be read.';
  } else if (now === NO_HOME) {
    copy = `The current home is ${NO_HOME}, which is none, so nothing is copied.`;
  } else {
    copy =
      'Where the path changes, TrueNAS copies the old home directory into the new one in a ' +
      'background job this tool does not watch; whether the old directory is then removed is ' +
      '(unconfirmed).';
  }
  return ` Home directory: ${current} → ${target}. ${copy} (Read from the TrueNAS implementation, not checked against a live system.)`;
}

/**
 * Matched on record id, which is all the account's list names. "None" is said
 * only where every privilege was read.
 */
function removedPrivileges(read: PrivilegeRead, removed: number[], names: Map<number, string> | string): string {
  if ('error' in read) return ` Whether the groups removed hold a privilege could not be read (${read.error}).`;
  let partial = false;
  const held = new Map<number, string[]>();
  for (const entry of read.rows) {
    const privilege = recordOrNull(entry);
    const groups = privilege?.['local_groups'];
    if (privilege === null || !Array.isArray(groups)) {
      partial = true;
      continue;
    }
    const roles = strictTextList(privilege['roles']);
    const admin =
      roles === null
        ? ', whose roles could not be read, so it may give full administrative access'
        : roles.includes('FULL_ADMIN')
          ? ', FULL ADMINISTRATIVE ACCESS (FULL_ADMIN)'
          : '';
    const label = `"${textOrNull(privilege['name']) ?? 'name not read'}"${admin}`;
    for (const group of groups) {
      const id = numberOrNull(recordOrNull(group)?.['id']);
      if (id === null) partial = true;
      else if (removed.includes(id)) held.set(id, [...(held.get(id) ?? []), label]);
    }
  }
  const texts = [...held].map(([id, labels]) => `${heldGroupText(id, names)} gives privilege ${labels.join(' and ')}`);
  const unread = partial ? ' Not every privilege could be read, so a group removed may hold others.' : '';
  if (texts.length === 0) return partial ? unread : ' None of the groups removed holds a privilege.';
  return ` THE ACCOUNT LOSES WHAT THESE GIVE IT, unless another of its groups gives the same: ${texts.join('; ')}.${unread}`;
}

function groupsChange(
  held: number[] | null,
  next: MemberGroup[],
  names: Map<number, string> | string,
  read: PrivilegeRead,
): string {
  const after = groupListText(next.map(groupText));
  if (held === null) {
    return (
      ` Other groups: which ones the account is in now could not be read, so what this adds and ` +
      `removes is not stated; afterwards it is in exactly ${after}.`
    );
  }
  const unnamed = typeof names === 'string' ? ` (Their names could not be read: ${names}.)` : '';
  const now = groupListText(held.map((id) => heldGroupText(id, names)));
  const added = next.filter((group) => !held.includes(group.id));
  const removed = held.filter((id) => !next.some((group) => group.id === id));
  if (added.length === 0 && removed.length === 0) {
    return ` Other groups: already exactly ${now}, so unchanged.${unnamed}`;
  }
  const adds = added.length === 0 ? '' : ` Adds ${added.map(groupText).join(', ')}.`;
  const removes =
    removed.length === 0
      ? ''
      : ` REMOVES ${removed.map((id) => heldGroupText(id, names)).join(', ')}.` +
        `${removedPrivileges(read, removed, names)} A group removed ` +
        'that holds a privilege or grants sudo commands CANNOT BE ADDED BACK from this catalog, ' +
        'since adding one is refused here and by `user_create`.';
  return ` Other groups: ${now} → ${after}.${adds}${removes}${unnamed}`;
}

/** `smb` is only ever sent as false. */
function smbChange(now: boolean | null, account: AccountRef): string {
  if (now === false) return ' SMB access: already off, so unchanged.';
  const lead =
    now === null ? ' SMB access: whether it is on now could not be read; it is turned OFF.' : ' SMB access: on → OFF.';
  return (
    `${lead} The account can no longer authenticate to SMB shares, and TrueNAS removes its SMB ` +
    'password entry (read from the TrueNAS implementation). TURNING IT BACK ON NEEDS A NEW ' +
    `PASSWORD, which no tool in this catalog sets; a person does it. ${webUiSentence(smbAccessStep(account))}`
  );
}

const UPDATE_REFUSED_LEAD = 'The account is not changed';

/** An unread membership may lose a group. */
function mayRemove(held: number[] | null, next: MemberGroup[]): boolean {
  return held === null || held.some((id) => !next.some((group) => group.id === id));
}

function withGroups(next: MemberGroup[]) {
  return (account: Record<string, unknown>) => ({ ...account, groups: next.map((group) => group.id) });
}

/**
 * The plan's group checks, made again before the call: the token binds the
 * names, not what the plan read. An account that cannot be read then refuses.
 */
async function checkGroupChange(
  ctx: ToolContext,
  id: number,
  names: string[],
  before: Record<string, unknown> | null,
  lookupError: string | null,
): Promise<MemberGroup[]> {
  if (before === null) {
    const why = lookupError === null ? 'it was not listed' : `user.query failed: ${lookupError}`;
    throw new Error(`The account with id ${id} could not be read when the change was sent (${why}), so its groups are not changed`);
  }
  const label = accountText(before, id);
  await refuseOwnGroups(ctx, before, label);
  const held = idList(before['groups']);
  const groups = await resolveGroups(ctx, names, new Set(held ?? []), UPDATE_REFUSED);
  await refusePrivilegedGroups(
    ctx,
    groups.filter((group) => !(held ?? []).includes(group.id)),
    UPDATE_REFUSED,
  );
  if (mayRemove(held, groups)) {
    refuseLockout(await lockout(ctx, id, withGroups(groups)), label, UPDATE_REFUSED_LEAD, true);
  }
  return groups;
}

function updateConfirmed(requested: ReturnType<typeof userUpdateRequest>, user: CreatedUser): boolean | null {
  const wanted: Record<string, string | boolean | null> = {};
  const got: Record<string, string | boolean | null> = {};
  if (requested.full_name !== undefined) [wanted['full_name'], got['full_name']] = [requested.full_name, user.full_name];
  if (requested.shell !== undefined) [wanted['shell'], got['shell']] = [requested.shell, user.shell];
  // A created home is stored under a name the system chose, so only a recorded one compares.
  if (requested.home !== undefined && requested.home_create === undefined) {
    [wanted['home'], got['home']] = [requested.home, user.home];
  }
  if (requested.groups !== undefined) {
    [wanted['groups'], got['groups']] = [membershipToken(requested.groups), membershipToken(user.groups)];
  }
  if (requested.smb !== undefined) [wanted['smb'], got['smb']] = [requested.smb, user.smb];
  return agreement(wanted, got);
}

const USER_UPDATE_GUIDANCE =
  '`requested` is exactly what was sent besides the id, with the groups as the ' +
  'ids they resolved to when the call was made. `previous` is the account as ' +
  'read immediately before the call, and `user` is the account the update ' +
  'itself answered with — never copied from the request. Both carry the same ' +
  "fields: `id`, the middleware's record id; `uid`, the POSIX user id; " +
  '`username`; `full_name`; `email`; `primary_group`, the record id of the ' +
  'group it owns new files as; `groups`, the record ids of its other groups, ' +
  'null where the list was absent or any entry of it could not be read; ' +
  '`home`, the path the system stored, which where a home directory was ' +
  'created is the new directory and not the path sent; `shell`; ' +
  '`password_disabled`; `smb`; and `locked`. Each is null where the system ' +
  'stated no value this tool could read. NO PASSWORD HASH, GENERATED PASSWORD ' +
  'OR SSH KEY IS RETURNED. `previous` is null either where the read failed, ' +
  'with `lookup_error` naming why, or where it listed no account with that id, ' +
  'with `lookup_error` null; the update is attempted in both cases, except ' +
  'that a change to `groups` then fails, since its checks are made on that ' +
  'read. `user` is ' +
  'null where the response was not a record, which is not evidence that ' +
  'nothing changed — `users_list` shows what the system now holds. ' +
  '`confirmed` is whether `user` holds every field that was sent, the home ' +
  'directory only where none was created: true is the system reporting back ' +
  'what was asked for; FALSE IS NOT A SUCCESS — the call did not reject and at ' +
  'least one of those was stored as something else; and null is a `user` that ' +
  'is null or in which one could not be read back and none read back as ' +
  'different.';

export const userUpdate: MutatingTool = {
  name: 'user_update',
  description:
    'Changes one existing local user account on this TrueNAS system: its full ' +
    'name, login shell, home directory, other groups, or SMB access. ' +
    'Two-phase: called without a confirmation_token it returns a plan for user ' +
    "approval; called with one it sends the change. `id` is the account's `id` " +
    "as `users_list` reports it — the middleware's record id, NOT the `uid` — " +
    'and at least one of `full_name`, `shell`, `home`, `groups` and `smb` is ' +
    'required. ONLY THE FIELDS NAMED ARE SENT. The plan states each one as it ' +
    'is now and as it will be, and names a shell that disables login. `groups` ' +
    'is the COMPLETE NEW SET of groups beyond the primary one, by name as ' +
    '`users_list` reports them — a group left out is removed — and the plan ' +
    'names which are added, and which removed with the privileges each gives. ' +
    'A group added must be local, and A GROUP ADDED THAT HOLDS A PRIVILEGE OR ' +
    'GRANTS SUDO COMMANDS IS REFUSED, as `user_create` refuses one; a group ' +
    'the account is already in is kept whatever it holds. A REMOVAL AFTER ' +
    'WHICH NO ACCOUNT CAN ADMINISTER THE SYSTEM IS REFUSED, and where that ' +
    'cannot be read in full the plan says so. The catalog will not change its ' +
    "own account's groups. These checks are made again when the change is " +
    'sent. `home` is an absolute path, and `home_create` true creates a ' +
    'directory for the account inside it; TrueNAS copies an existing home to ' +
    'the new one in a background job. `smb` accepts only false: TURNING SMB ' +
    'ACCESS ON NEEDS A NEW PASSWORD, and PASSWORDS, SSH KEYS AND EVERY OTHER ' +
    'CREDENTIAL ARE REFUSED as arguments, as are the username, uid, primary ' +
    'group, email and sudo commands; the refusal names the web UI page where ' +
    'a person sets one. Locking is `user_set_locked`. THE PLAN FAILS — naming ' +
    'why — for an id `users_list` does not report, and for an account that is ' +
    'not local, or is `builtin` or `immutable`, or where either could not be ' +
    'read. `destructiveness` is `reversible`: the same call with the earlier ' +
    'values puts them back, EXCEPT SMB access turned off, which needs a ' +
    'person in the web UI; a home already copied; and a group removed that ' +
    'holds a privilege or grants sudo commands, since adding one is refused.',
  resultGuidance: USER_UPDATE_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      id: {
        type: 'integer',
        description:
          "The account's `id` as `users_list` reports it, on the system being targeted. Not the `uid`.",
      },
      full_name: { type: 'string', description: "Optional; the account holder's new full name." },
      shell: { type: 'string', description: 'Optional; the new login shell, e.g. "/usr/bin/bash".' },
      home: {
        type: 'string',
        description: 'Optional; the absolute path recorded as the home directory, or made in with `home_create`.',
      },
      home_create: {
        type: 'boolean',
        description: 'Optional, and only with `home`; true creates a home directory for the account in that path.',
      },
      groups: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional; the complete new set of groups beyond the primary one, by name. A group left out is removed.',
      },
      smb: {
        type: 'boolean',
        enum: [false],
        description: 'Optional, and only false: turns SMB access off.',
      },
    },
    required: ['id'],
  },
  requiredRole: Role.Full,
  mutating: true,
  // The exceptions to reversing it are stated in the description and the plan.
  destructiveness: 'reversible',
  // An id means a different account on every system.
  singleSystem: true,
  normalizeArgs(rawArgs) {
    return { ...parseUserUpdate(rawArgs) };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const parsed = parseUserUpdate(rawArgs);
    const { id } = parsed;
    const row = await targetAccount(ctx, id);
    const label = accountText(row, id);
    refuseProtectedAccount(row, label, 'change');
    const held = idList(row['groups']);
    const names = parsed.groups ?? [];
    let groups: MemberGroup[] = [];
    let read: PrivilegeRead = { rows: [] };
    let remaining = '';
    if (parsed.groups !== undefined) {
      await refuseOwnGroups(ctx, row, label);
      groups = await resolveGroups(ctx, names, new Set(held ?? []), UPDATE_REFUSED);
      const added = groups.filter((group) => !(held ?? []).includes(group.id));
      await refusePrivilegedGroups(ctx, added, UPDATE_REFUSED);
      read = await readPrivileges(ctx);
      if (mayRemove(held, groups)) {
        remaining = lockoutSentence(refuseLockout(await lockout(ctx, id, withGroups(groups), read), label, UPDATE_REFUSED_LEAD));
      }
    }
    const steps: PlanStep[] = [
      {
        method: 'user.query',
        params: [[['id', '=', id]], {}],
        description:
          `Read the account with id ${id}, to report every field as it was immediately before ` +
          'the change. Changes nothing.' +
          (parsed.groups === undefined
            ? ''
            : ' It is also what the checks below are made against, which tells which groups named ' +
              'are being added and removed; if it cannot be read then, nothing is changed.'),
      },
    ];
    if (parsed.groups !== undefined) {
      steps.push({
        method: 'auth.me',
        params: [],
        description:
          'Read which account this catalog is signed in as. If it is this one, or cannot be read, ' +
          'nothing is changed. Changes nothing.',
      });
    }
    if (names.length > 0) {
      steps.push({
        method: 'group.query',
        params: [[['name', 'in', names]], {}],
        description:
          `Look up ${plural(names.length, 'group')} by name, to send the ids the system holds ` +
          `them under — ${groups.map(groupText).join(', ')} when this plan was made. Changes ` +
          'nothing. If any of them is not listed or not local when this runs, or one being added ' +
          'grants sudo commands, nothing is changed.',
      });
    }
    if (parsed.groups !== undefined) {
      steps.push({
        method: 'privilege.query',
        params: [[], {}],
        description:
          'Read every privilege, to refuse the change if a group being added holds one — none ' +
          'did when this plan was made. Changes nothing. If one does when this runs, nothing is ' +
          'changed. Where a group may be removed it is read a second time, with the step after.',
      });
      steps.push({
        method: 'user.query',
        params: [[['local', '=', true]], {}],
        description:
          'Read every local account, made only where a group may be removed. If no account is then ' +
          'found able to administer the system afterwards, and everything was read, or if this read ' +
          'or the second privilege read fails, nothing is changed. Changes nothing.',
      });
    }
    const groupLine =
      parsed.groups === undefined
        ? ''
        : groupsChange(held, groups, await heldGroupNames(ctx, held ?? []), read) + remaining;
    steps.push({
      method: 'user.update',
      params: [id, userUpdateRequest(parsed, groups)],
      description:
        `Change local user ${label}. Only the fields below are sent, and nothing else about the ` +
        'account changes; no password, SSH key or other credential is set.' +
        (parsed.full_name === undefined ? '' : fieldChange('Full name', row['full_name'], parsed.full_name)) +
        (parsed.shell === undefined ? '' : shellChange(row['shell'], parsed.shell)) +
        homeChange(parsed, row['home']) +
        groupLine +
        (parsed.smb === undefined ? '' : smbChange(booleanOrNull(row['smb']), textOrNull(row['username']) ?? { id })),
    });
    return steps;
  },
  async execute(ctx, rawArgs) {
    const parsed = parseUserUpdate(rawArgs);
    const { id } = parsed;
    // Caught: it only reports the prior state, except that a groups change is checked on it.
    let before: Record<string, unknown> | null = null;
    let lookupError: string | null = null;
    try {
      before = rowWithId(await readAccount(ctx, id), id);
    } catch (reason) {
      lookupError = errorText(reason);
    }
    const groups = parsed.groups === undefined ? [] : await checkGroupChange(ctx, id, parsed.groups, before, lookupError);
    const requested = userUpdateRequest(parsed, groups);
    const answer: unknown = await firstValueFrom(ctx.system.client.api.call('user.update', [id, requested]));
    const updated = recordOrNull(answer);
    const user = updated === null ? null : createdUser(updated);
    return {
      id,
      requested,
      previous: before === null ? null : createdUser(before),
      lookup_error: lookupError,
      user,
      confirmed: user === null ? null : updateConfirmed(requested, user),
    };
  },
};
