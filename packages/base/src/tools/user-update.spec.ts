import { describe, expect, it } from 'vitest';
import { of, throwError } from 'rxjs';
import { Role } from '@/interfaces';
import { fakeSystem, failingSystem } from '@/testing/fake-systems';
import { userUpdate } from '@/tools/index';

describe('user_update', () => {
  /**
   * The account to change, as `user.query` lists it. `unixhash`, `smbhash` and
   * `sshpubkey` are real fields of the row and are here to be kept out.
   */
  const sam = {
    id: 41,
    uid: 3010,
    username: 'sam',
    full_name: 'Sam Jones',
    email: null,
    local: true,
    builtin: false,
    immutable: false,
    locked: false,
    smb: true,
    password_disabled: false,
    shell: '/usr/bin/zsh',
    home: '/mnt/tank/homes/sam',
    group: { id: 12, gid: 3001, name: 'projects' },
    groups: [13],
    unixhash: '$6$salt$hash',
    smbhash: 'ABCDEF0123456789',
    sshpubkey: 'ssh-ed25519 AAAA key',
  };

  /** Every account the fake lists; it ignores the filter, as a dropped one would. */
  const accounts = [{ ...sam, id: 5, uid: 3000, username: 'someoneelse', full_name: 'Someone Else' }, sam];

  /**
   * The groups. `staff` is held already and holds a privilege; `admins` holds
   * one and is not held; `wheel` grants sudo; `corp` is a directory group.
   */
  const groups = [
    { id: 12, gid: 3001, name: 'projects', local: true },
    { id: 13, gid: 3002, name: 'staff', local: true },
    { id: 14, gid: 3003, name: 'media', local: true, sudo_commands: [], sudo_commands_nopasswd: [] },
    { id: 15, gid: 3004, name: 'wheel', local: true, sudo_commands: ['ALL'] },
    { id: 16, gid: 3005, name: 'admins', local: true },
    { id: 17, gid: 9001, name: 'corp', local: false },
  ];

  const privileges = [
    { id: 2, name: 'Ops', local_groups: [{ id: 13, gid: 3002 }, { id: 16, gid: 3005 }], ds_groups: [] },
  ];

  /** The catalog is signed in as `admin`, uid 950. */
  const me = { pw_name: 'admin', pw_uid: 950 };

  /** What `user.update` answers with: the updated account, password fields and all. */
  const answered = (changes: Record<string, unknown>) => ({ ...sam, ...changes, password: 'generated-secret' });

  const system = (overrides: Partial<Record<string, unknown>> = {}) =>
    fakeSystem({
      'user.query': accounts,
      'group.query': groups,
      'privilege.query': privileges,
      'auth.me': me,
      'user.update': answered({}),
      ...overrides,
    });

  it('is a reversible mutating tool needing full access', () => {
    expect(userUpdate).toMatchObject({
      name: 'user_update',
      mutating: true,
      destructiveness: 'reversible',
      requiredRole: Role.Full,
    });
    expect((userUpdate.inputSchema as { required: string[] }).required).toEqual(['id']);
    expect(userUpdate.description).toContain('TURNING SMB ACCESS ON NEEDS A NEW PASSWORD');
    expect(userUpdate.resultGuidance).toContain('NO PASSWORD HASH, GENERATED PASSWORD OR SSH KEY IS RETURNED');
  });

  describe('argument validation', () => {
    const reject = (bad: Record<string, unknown>, message: RegExp) =>
      expect(() => userUpdate.normalizeArgs?.(bad)).toThrow(message);

    it('requires a whole-number id and at least one field', () => {
      reject({ full_name: 'Sam' }, /"id" is required and must be a whole number/);
      reject({ id: 4.5, full_name: 'Sam' }, /"id" is required and must be a whole number/);
      reject({ id: 41 }, /Name at least one of "full_name", "shell", "home", "groups" or "smb"/);
    });

    it('refuses every credential, naming why', () => {
      for (const key of ['password', 'random_password', 'password_disabled', 'ssh_password_enabled', 'sshpubkey']) {
        reject({ id: 41, [key]: 'x' }, new RegExp(`"${key}" is not accepted by this tool: passwords, SSH keys`));
      }
    });

    it('refuses the lock, and what is out of scope', () => {
      reject({ id: 41, locked: true }, /"locked" is not accepted by this tool: `user_set_locked`/);
      for (const key of ['username', 'uid', 'group', 'email', 'sudo_commands', 'home_mode', 'userns_idmap']) {
        reject({ id: 41, [key]: 'x' }, new RegExp(`"${key}" is not accepted by this tool: out of this tool's scope`));
      }
    });

    it('takes smb only as false', () => {
      reject({ id: 41, smb: true }, /"smb" may only be false: TrueNAS turns SMB access on .* only together with a new password/);
      reject({ id: 41, smb: 'false' }, /"smb" must be a boolean/);
    });

    it('names the web UI page and the account by id where a refused credential or SMB is set (truenas-mcp#38)', () => {
      const refused = (bad: Record<string, unknown>, text: string) =>
        expect(() => userUpdate.normalizeArgs?.(bad)).toThrow(text);
      const page =
        'In the TrueNAS web UI, open Credentials > Users (/ui/credentials/users) and, for the account with id 41 ' +
        '(adding "?username=" and the username `users_list` reports for it to the path selects it),';
      refused({ id: 41, password: 'x' }, `${page} edit it and set a password`);
      refused({ id: 41, smb: true }, `${page} edit it, set a password`);
      refused({ id: 'x', password: 'x' }, 'for the account, selected in the list,');
    });

    it('checks the text fields, the home and the groups', () => {
      reject({ id: 41, full_name: '' }, /"full_name" must be a non-empty string/);
      reject({ id: 41, shell: 3 }, /"shell" must be a non-empty string/);
      reject({ id: 41, home: 'homes/sam' }, /"home" must be an absolute path/);
      reject({ id: 41, home_create: true }, /"home_create" needs "home"/);
      reject({ id: 41, home: '/mnt/tank/homes', home_create: 'yes' }, /"home_create" must be a boolean/);
      reject({ id: 41, groups: 'staff' }, /"groups" must be a list of group names/);
      reject({ id: 41, groups: ['staff', 'staff'] }, /"groups" names "staff" more than once/);
    });

    it('normalizes to what was passed, dropping unknown keys and a false home_create', () => {
      expect(
        userUpdate.normalizeArgs?.({ smb: false, groups: [], id: 41, home: '/h', home_create: false, systems: 'all' }),
      ).toEqual({ id: 41, home: '/h', groups: [], smb: false });
    });
  });

  describe('the plan it returns', () => {
    it('is the read and the update where no groups are named', async () => {
      const { ctx, query } = system();
      const steps = await userUpdate.plan(ctx, { id: 41, full_name: 'Samantha Jones' });
      expect(steps.map((step) => step.method)).toEqual(['user.query', 'user.update']);
      expect(steps[0].params).toEqual([[['id', '=', 41]], {}]);
      expect(query).toHaveBeenCalledWith('user.query', (steps[0].params as unknown[])[0]);
      expect(steps[1].params).toEqual([41, { full_name: 'Samantha Jones' }]);
      expect(steps[0].description).not.toContain('groups named');
    });

    it('adds the group lookup and the privilege read where groups are named', async () => {
      const steps = await userUpdate.plan(system().ctx, { id: 41, groups: ['staff', 'media'] });
      expect(steps.map((step) => step.method)).toEqual(['user.query', 'group.query', 'privilege.query', 'user.update']);
      expect(steps[0].description).toContain('every group named is checked as though it were');
      expect(steps[1].params).toEqual([[['name', 'in', ['staff', 'media']]], {}]);
      expect(steps[1].description).toContain('"staff" (id 13, gid 3002), "media" (id 14, gid 3003) when this plan was made');
      expect(steps[3].params).toEqual([41, { groups: [13, 14] }]);
    });

    it('skips the lookup for an empty list, which removes every group', async () => {
      const steps = await userUpdate.plan(system().ctx, { id: 41, groups: [] });
      expect(steps.map((step) => step.method)).toEqual(['user.query', 'privilege.query', 'user.update']);
      expect(steps[2].params).toEqual([41, { groups: [] }]);
      expect(steps[2].description).toContain(
        'Other groups: "staff" (id 13) → no group beyond its primary one. REMOVES "staff" (id 13)',
      );
    });

    it('states each field as it is now and as it will be', async () => {
      const steps = await userUpdate.plan(system().ctx, {
        id: 41,
        full_name: 'Samantha Jones',
        shell: '/usr/bin/zsh',
      });
      const step = steps[1];
      expect(step.description).toContain('Change local user "sam" (full name "Sam Jones", id 41).');
      expect(step.description).toContain('no password, SSH key or other credential is set');
      expect(step.description).toContain('Full name: "Sam Jones" → "Samantha Jones".');
      expect(step.description).toContain('Login shell: already "/usr/bin/zsh", so unchanged.');
      const [, unread] = await userUpdate.plan(system({ 'user.query': [{ ...sam, shell: null }] }).ctx, {
        id: 41,
        shell: '/usr/bin/bash',
      });
      expect(unread.description).toContain('Login shell: not readable now; set to "/usr/bin/bash".');
    });

    it('names the groups added and removed, and the ones kept', async () => {
      const added = await userUpdate.plan(system().ctx, { id: 41, groups: ['staff', 'media'] });
      expect(added[3].description).toContain(
        'Other groups: "staff" (id 13) → "staff" (id 13, gid 3002), "media" (id 14, gid 3003). Adds "media" (id 14, gid 3003).',
      );
      expect(added[3].description).not.toContain('REMOVES');
      const removed = await userUpdate.plan(system().ctx, { id: 41, groups: ['media'] });
      expect(removed[3].description).toContain('REMOVES "staff" (id 13), and with it whatever privilege');
      expect(removed[3].description).toContain('grants sudo commands CANNOT BE ADDED BACK from this catalog');
      const kept = await userUpdate.plan(system().ctx, { id: 41, groups: ['staff'] });
      expect(kept[3].description).toContain('Other groups: already exactly "staff" (id 13), so unchanged.');
    });

    it('says where what the account is in now could not be read', async () => {
      const steps = await userUpdate.plan(system({ 'user.query': [{ ...sam, groups: undefined }] }).ctx, {
        id: 41,
        groups: ['media'],
      });
      expect(steps[3].description).toContain(
        'Other groups: which ones the account is in now could not be read, so what this adds and removes is not stated; afterwards it is in exactly "media" (id 14, gid 3003).',
      );
    });

    it('names a held group by id where its name could not be read, saying why', async () => {
      const { ctx, query } = system();
      query.mockImplementation((method: string, filters: unknown[][]) =>
        method === 'group.query' && filters[0][0] === 'id' ? throwError(() => ({ reason: 'busy' })) : of(
          { 'user.query': accounts, 'group.query': groups, 'privilege.query': privileges }[method],
        ),
      );
      const steps = await userUpdate.plan(ctx, { id: 41, groups: ['media'] });
      expect(steps[3].description).toContain('REMOVES id 13 (name not read)');
      expect(steps[3].description).toContain('(Their names could not be read: group.query failed: busy.)');
      query.mockImplementation((method: string, filters: unknown[][]) =>
        method === 'group.query' && filters[0][0] === 'id' ? of('nope') : of(
          { 'user.query': accounts, 'group.query': groups, 'privilege.query': privileges }[method],
        ),
      );
      const odd = await userUpdate.plan(ctx, { id: 41, groups: ['media'] });
      expect(odd[3].description).toContain('(Their names could not be read: group.query did not answer with a list.)');
      query.mockImplementation((method: string, filters: unknown[][]) =>
        method === 'group.query' && filters[0][0] === 'id' ? of([{ id: 13 }, 'junk']) : of(
          { 'user.query': accounts, 'group.query': groups, 'privilege.query': privileges }[method],
        ),
      );
      const nameless = await userUpdate.plan(ctx, { id: 41, groups: ['media'] });
      expect(nameless[3].description).toContain('REMOVES id 13 (name not read)');
      expect(nameless[3].description).not.toContain('Their names');
    });

    it('states a recorded home, a created one, and what is copied', async () => {
      const recorded = await userUpdate.plan(system().ctx, { id: 41, home: '/mnt/data/sam' });
      expect(recorded[1].params).toEqual([41, { home: '/mnt/data/sam' }]);
      expect(recorded[1].description).toContain(
        'Home directory: "/mnt/tank/homes/sam" → "/mnt/data/sam", recorded as it is; nothing is created there',
      );
      expect(recorded[1].description).toContain('TrueNAS copies the old home directory into the new one');
      const created = await userUpdate.plan(system({ 'user.query': [{ ...sam, home: '/var/empty' }] }).ctx, {
        id: 41,
        home: '/mnt/data',
        home_create: true,
      });
      expect(created[1].params).toEqual([41, { home: '/mnt/data', home_create: true }]);
      expect(created[1].description).toContain('a new directory CREATED inside "/mnt/data"');
      expect(created[1].description).toContain('The current home is /var/empty, which is none, so nothing is copied.');
      const unread = await userUpdate.plan(system({ 'user.query': [{ ...sam, home: 7 }] }).ctx, {
        id: 41,
        home: '/mnt/data/sam',
      });
      expect(unread[1].description).toContain('Home directory: not readable now →');
      expect(unread[1].description).toContain('Whether the old home is copied could not be told');
    });

    it('states what turning SMB off costs, and an account already off', async () => {
      const off = await userUpdate.plan(system().ctx, { id: 41, smb: false });
      expect(off[1].params).toEqual([41, { smb: false }]);
      expect(off[1].description).toContain('SMB access: on → OFF.');
      expect(off[1].description).toContain('TURNING IT BACK ON NEEDS A NEW PASSWORD');
      const already = await userUpdate.plan(system({ 'user.query': [{ ...sam, smb: false }] }).ctx, { id: 41, smb: false });
      expect(already[1].description).toContain('SMB access: already off, so unchanged.');
      const unread = await userUpdate.plan(system({ 'user.query': [{ ...sam, smb: 'yes' }] }).ctx, { id: 41, smb: false });
      expect(unread[1].description).toContain('SMB access: whether it is on now could not be read; it is turned OFF.');
    });

    it('names the web UI page where a person turns SMB back on, by username or else by id (truenas-mcp#38)', async () => {
      const off = await userUpdate.plan(system().ctx, { id: 41, smb: false });
      expect(off[1].description).toContain(
        `a person does it. In the TrueNAS web UI, open Credentials > Users (/ui/credentials/users?username=${sam.username}) ` +
          `and, for the account "${sam.username}", edit it, set a password`,
      );
      const nameless = await userUpdate.plan(system({ 'user.query': [{ ...sam, username: null }] }).ctx, { id: 41, smb: false });
      expect(nameless[1].description).toContain('(/ui/credentials/users) and, for the account with id 41 (adding "?username="');
    });

    it('fails on an id no listed account has, and on a read that failed', async () => {
      await expect(userUpdate.plan(system().ctx, { id: 99, shell: '/bin/sh' })).rejects.toThrow(
        /No user account with id 99 on this system/,
      );
      const failing = failingSystem({}, { 'user.query': { reason: 'denied' } });
      await expect(userUpdate.plan(failing.ctx, { id: 41, shell: '/bin/sh' })).rejects.toThrow(
        'The account with id 41 could not be read (user.query failed: denied)',
      );
    });

    it('refuses a directory, builtin or immutable account, saying it does not change it', async () => {
      await expect(
        userUpdate.plan(system({ 'user.query': [{ ...sam, local: false }] }).ctx, { id: 41, shell: '/bin/sh' }),
      ).rejects.toThrow(/is not reported as a local account, and this tool does not change it/);
      await expect(
        userUpdate.plan(system({ 'user.query': [{ ...sam, immutable: true }] }).ctx, { id: 41, shell: '/bin/sh' }),
      ).rejects.toThrow(/is immutable \(immutable true\), and this tool does not change it/);
    });

    it('refuses a group being added that holds a privilege or grants sudo, or is not local', async () => {
      await expect(userUpdate.plan(system().ctx, { id: 41, groups: ['staff', 'admins'] })).rejects.toThrow(
        /Group "admins" holds privilege "Ops"/,
      );
      await expect(userUpdate.plan(system().ctx, { id: 41, groups: ['wheel'] })).rejects.toThrow(
        /Group "wheel" grants sudo commands/,
      );
      await expect(userUpdate.plan(system().ctx, { id: 41, groups: ['corp'] })).rejects.toThrow(
        /Group "corp" is not reported as a local group/,
      );
    });

    it('keeps a group already held whatever it holds', async () => {
      const held = system({ 'user.query': [{ ...sam, groups: [13, 15] }] });
      const steps = await userUpdate.plan(held.ctx, { id: 41, groups: ['staff', 'wheel', 'media'] });
      expect(steps[3].params).toEqual([41, { groups: [13, 15, 14] }]);
    });

    it('checks every group named as added where the account names no groups', async () => {
      await expect(
        userUpdate.plan(system({ 'user.query': [{ ...sam, groups: undefined }] }).ctx, { id: 41, groups: ['staff'] }),
      ).rejects.toThrow(/Group "staff" holds privilege "Ops"/);
    });

    it('says a failed group or privilege read changes nothing', async () => {
      const groupsDown = failingSystem(
        { 'user.query': accounts, 'auth.me': me },
        { 'group.query': { reason: 'down' } },
      );
      await expect(userUpdate.plan(groupsDown.ctx, { id: 41, groups: ['media'] })).rejects.toThrow(
        'The groups named could not be read (group.query failed: down), so the account is not changed',
      );
      const privilegesDown = failingSystem(
        { 'user.query': accounts, 'auth.me': me, 'group.query': groups },
        { 'privilege.query': { reason: 'down' } },
      );
      await expect(userUpdate.plan(privilegesDown.ctx, { id: 41, groups: ['media'] })).rejects.toThrow(
        /privilege.query failed: down\), so the account is not changed/,
      );
    });

    it("refuses to change the groups of the catalog's own account, and only its groups", async () => {
      const own = system({ 'auth.me': { pw_name: 'sam', pw_uid: 1 } });
      await expect(userUpdate.plan(own.ctx, { id: 41, groups: ['staff'] })).rejects.toThrow(
        /is the account this catalog is signed in to this system as \(auth.me\), and the catalog will not change its own groups/,
      );
      const steps = await userUpdate.plan(own.ctx, { id: 41, shell: '/bin/sh' });
      expect(steps.map((step) => step.method)).toEqual(['user.query', 'user.update']);
      const unread = failingSystem({ 'user.query': accounts }, { 'auth.me': { reason: 'gone' } });
      await expect(userUpdate.plan(unread.ctx, { id: 41, groups: ['staff'] })).rejects.toThrow(
        /Which account this catalog is signed in as could not be read \(auth.me failed: gone\), so changing the groups/,
      );
    });
  });

  describe('execution', () => {
    it('sends the fields named and reads the account back off the response', async () => {
      const { ctx, call } = system({
        'user.update': answered({ full_name: 'Samantha Jones', groups: [14, 13], smb: false }),
      });
      const result = (await userUpdate.execute(ctx, {
        id: 41,
        full_name: 'Samantha Jones',
        groups: ['staff', 'media'],
        smb: false,
      })) as Record<string, unknown>;
      expect(call).toHaveBeenCalledWith('user.update', [41, { full_name: 'Samantha Jones', groups: [13, 14], smb: false }]);
      expect(result).toMatchObject({
        id: 41,
        requested: { full_name: 'Samantha Jones', groups: [13, 14], smb: false },
        previous: { id: 41, full_name: 'Sam Jones', groups: [13], smb: true, primary_group: 12 },
        lookup_error: null,
        user: { id: 41, full_name: 'Samantha Jones', groups: [14, 13], smb: false },
        confirmed: true,
      });
      const text = JSON.stringify(result);
      for (const secret of ['$6$salt$hash', 'ABCDEF0123456789', 'ssh-ed25519', 'generated-secret']) {
        expect(text).not.toContain(secret);
      }
    });

    it('is not confirmed where a field was stored as something else', async () => {
      const { ctx } = system({ 'user.update': answered({ shell: '/bin/sh' }) });
      const result = (await userUpdate.execute(ctx, { id: 41, shell: '/usr/bin/bash' })) as Record<string, unknown>;
      expect(result['confirmed']).toBe(false);
    });

    it('compares a recorded home, and not a created one', async () => {
      const recorded = system({ 'user.update': answered({ home: '/mnt/data/sam' }) });
      expect(
        ((await userUpdate.execute(recorded.ctx, { id: 41, home: '/mnt/data/sam' })) as Record<string, unknown>)['confirmed'],
      ).toBe(true);
      const created = system({ 'user.update': answered({ home: '/mnt/data/sam' }) });
      expect(
        ((await userUpdate.execute(created.ctx, { id: 41, home: '/mnt/data', home_create: true, shell: '/usr/bin/zsh' })) as Record<
          string,
          unknown
        >)['confirmed'],
      ).toBe(true);
    });

    it('reports a response that is not a record as no account and no confirmation', async () => {
      const { ctx } = system({ 'user.update': null });
      expect(await userUpdate.execute(ctx, { id: 41, shell: '/bin/sh' })).toMatchObject({ user: null, confirmed: null });
    });

    it('still sends the change where the read before it failed or listed no such account', async () => {
      const failing = failingSystem({ 'user.update': answered({ shell: '/bin/sh' }) }, { 'user.query': { reason: 'busy' } });
      expect(await userUpdate.execute(failing.ctx, { id: 41, shell: '/bin/sh' })).toMatchObject({
        previous: null,
        lookup_error: 'busy',
        confirmed: true,
      });
      expect(failing.call).toHaveBeenCalledWith('user.update', [41, { shell: '/bin/sh' }]);
      const gone = system({ 'user.query': [] });
      expect(await userUpdate.execute(gone.ctx, { id: 41, shell: '/bin/sh' })).toMatchObject({
        previous: null,
        lookup_error: null,
      });
    });

    it('checks every group as added where the read before failed, and sends nothing on a refusal', async () => {
      const failing = failingSystem(
        { 'group.query': groups, 'privilege.query': privileges, 'user.update': answered({}) },
        { 'user.query': { reason: 'busy' } },
      );
      await expect(userUpdate.execute(failing.ctx, { id: 41, groups: ['staff'] })).rejects.toThrow(
        /Group "staff" holds privilege "Ops"/,
      );
      expect(failing.call).not.toHaveBeenCalledWith('user.update', expect.anything());
    });

    it('resolves the groups again, refusing one that became privileged since the plan', async () => {
      const { ctx, call } = system({
        'privilege.query': [{ id: 3, name: 'New', local_groups: [{ id: 14, gid: 3003 }] }],
      });
      await expect(userUpdate.execute(ctx, { id: 41, groups: ['staff', 'media'] })).rejects.toThrow(
        /Group "media" holds privilege "New"/,
      );
      expect(call).not.toHaveBeenCalledWith('user.update', expect.anything());
    });

    it('makes no group lookup for an empty list', async () => {
      const { ctx, query, call } = system({ 'user.update': answered({ groups: [] }) });
      expect(await userUpdate.execute(ctx, { id: 41, groups: [] })).toMatchObject({ confirmed: true });
      expect(query).not.toHaveBeenCalledWith('group.query', expect.anything());
      expect(call).toHaveBeenCalledWith('user.update', [41, { groups: [] }]);
    });
  });
});
