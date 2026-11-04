import { describe, expect, it } from 'vitest';
import { Role } from '@/interfaces';
import { fakeSystem, failingSystem } from '@/testing/fake-systems';
import { groupCreate } from '@/tools/index';

describe('group_create', () => {
  /** Every account as `user.query` lists it; the fake ignores the filter, as a dropped one would. */
  const users = [
    { id: 5, uid: 3000, username: 'alice', local: true, unixhash: '$6$salt$hash' },
    { id: 6, uid: 3001, username: 'bob', local: true },
    { id: 90, uid: 1500000, username: 'CORP\\carol', local: false },
  ];

  /**
   * Every group as `group.query` lists it. The fake answers the plan's name
   * check and the read after the create from the same list, so the created
   * group is in it and the name check is overridden where the plan must pass.
   */
  const created = {
    id: 21,
    gid: 3005,
    name: 'projects',
    local: true,
    smb: false,
    users: [5, 6],
    roles: [],
    builtin: false,
    sudo_commands: [],
    sudo_commands_nopasswd: [],
  };

  /** One privilege, granted to a resolved group, and one naming a gid no group holds. */
  const privileges = [
    { id: 1, name: 'Local Administrator', local_groups: [{ id: 1, gid: 544, group: 'builtin_administrators' }] },
    { id: 2, name: 'Old Ops', local_groups: [{ gid: 3009, group: null }] },
  ];

  const system = (overrides: Partial<Record<string, unknown>> = {}) =>
    fakeSystem({
      'user.query': users,
      'group.query': [{ id: 3, gid: 3002, name: 'staff', local: true }],
      'privilege.query': privileges,
      'group.create': 21,
      ...overrides,
    });

  /** A system whose group listing is the created group, as it is after the create. */
  const afterCreate = (overrides: Partial<Record<string, unknown>> = {}) =>
    system({ 'group.query': [created], ...overrides });

  const args = { name: 'projects', users: ['alice', 'bob'] };

  it('is a reversible mutating tool needing full access', () => {
    expect(groupCreate).toMatchObject({
      name: 'group_create',
      mutating: true,
      destructiveness: 'reversible',
      requiredRole: Role.Full,
    });
  });

  it('has no sudo, gid or idmap argument in its schema', () => {
    const schema = groupCreate.inputSchema as { properties: Record<string, unknown>; required: string[] };
    expect(Object.keys(schema.properties)).toEqual(['name', 'users', 'smb']);
    expect(schema.required).toEqual(['name']);
  });

  it('says it deletes nothing, that the system chooses the gid, and where privileges are read', () => {
    expect(groupCreate.description).toContain('NO TOOL IN THIS CATALOG DELETES A GROUP');
    expect(groupCreate.description).toContain('THE SYSTEM CHOOSES THE GID');
    expect(groupCreate.resultGuidance).toContain('`privileges_list`');
    expect(groupCreate.description).toContain('`user_create`');
  });

  describe('argument validation', () => {
    const reject = (bad: Record<string, unknown>, message: RegExp) =>
      expect(() => groupCreate.normalizeArgs?.(bad)).toThrow(message);

    it('refuses sudo by name, saying it would make every member an administrator', () => {
      for (const key of ['sudo_commands', 'sudo_commands_nopasswd']) {
        reject({ ...args, [key]: ['ALL'] }, new RegExp(`"${key}" is not accepted by this tool: a group granting sudo commands makes every member an administrator`));
      }
    });

    it('refuses gid, idmap and duplicate gids by name', () => {
      for (const key of ['gid', 'userns_idmap', 'allow_duplicate_gid']) {
        reject({ ...args, [key]: 1 }, new RegExp(`"${key}" is not accepted by this tool: out of this tool's scope`));
      }
    });

    it('requires a name, and takes users as usernames, each once', () => {
      reject({ users: ['alice'] }, /"name" is required/);
      reject({ name: '' }, /"name" must be a non-empty string/);
      reject({ ...args, users: 'alice' }, /"users" must be a list of usernames/);
      reject({ ...args, users: ['alice', 3] }, /"users" must be a list of usernames/);
      reject({ ...args, users: ['alice', 'alice'] }, /"users" names "alice" more than once/);
    });

    it('takes smb as a boolean, and normalizes an omitted one to the false that is sent', () => {
      reject({ ...args, smb: 'true' }, /"smb" must be a boolean/);
      expect(groupCreate.normalizeArgs?.({ name: 'projects' })).toEqual({ name: 'projects', users: [], smb: false });
      expect(groupCreate.normalizeArgs?.({ name: 'projects', smb: false })).toEqual(
        groupCreate.normalizeArgs?.({ name: 'projects' }),
      );
    });

    it('normalizes to the arguments it takes, in one order, dropping unknown keys', () => {
      expect(groupCreate.normalizeArgs?.({ smb: true, users: ['bob'], name: 'projects', systems: 'all' })).toEqual({
        name: 'projects',
        users: ['bob'],
        smb: true,
      });
    });

    it('executes nothing when an argument is unreadable', async () => {
      const { ctx, query, call } = system();
      await expect(groupCreate.execute(ctx, { ...args, gid: 3000 })).rejects.toThrow(/"gid"/);
      expect(query).not.toHaveBeenCalled();
      expect(call).not.toHaveBeenCalled();
    });
  });

  describe('the plan it returns', () => {
    it('is the member lookup, the create and the read back, sending ids and smb', async () => {
      const { ctx, query } = system();
      const steps = await groupCreate.plan(ctx, args);
      expect(steps.map((step) => step.method)).toEqual(['user.query', 'group.create', 'group.query']);
      expect(steps[1].params).toEqual([{ name: 'projects', users: [5, 6], smb: false }]);
      // The member filter is written twice, once in the read and once in the
      // step; this assertion is what keeps the two in step.
      expect(query).toHaveBeenCalledWith('user.query', (steps[0].params as unknown[])[0]);
      expect(steps[0].description).toContain('"alice" (id 5, uid 3000), "bob" (id 6, uid 3001) when this plan was made');
      expect(steps[1].description).toContain('Create local group "projects" with 2 members "alice" (id 5, uid 3000)');
      expect(steps[1].description).toContain('SMB is off (smb false).');
      expect(steps[1].description).toContain('No gid is sent, so the system chooses it');
      expect(steps[2].params).toEqual([[['name', '=', 'projects']], {}]);
    });

    it('has no member lookup where no member is named, and says SMB is on where asked', async () => {
      const { ctx, query } = system();
      const steps = await groupCreate.plan(ctx, { name: 'projects', smb: true });
      expect(steps.map((step) => step.method)).toEqual(['group.create', 'group.query']);
      expect(steps[0].params).toEqual([{ name: 'projects', users: [], smb: true }]);
      expect(steps[0].description).toContain('with no members');
      expect(steps[0].description).toContain('SMB is ON (smb true)');
      expect(query.mock.calls.map((c) => c[0])).not.toContain('user.query');
    });

    it('resolves members on the response, by username, not on the first row', async () => {
      const [, step] = await groupCreate.plan(system().ctx, { name: 'projects', users: ['bob'] });
      expect(step.params).toEqual([{ name: 'projects', users: [6], smb: false }]);
    });

    it('fails on an unknown, directory, ambiguous or unidentifiable account, naming it', async () => {
      await expect(groupCreate.plan(system().ctx, { ...args, users: ['nosuch'] })).rejects.toThrow(
        /No account named "nosuch" on this system/,
      );
      await expect(groupCreate.plan(system().ctx, { ...args, users: ['CORP\\carol'] })).rejects.toThrow(
        /Account "CORP\\carol" is not reported as a local account/,
      );
      await expect(
        groupCreate.plan(system({ 'user.query': [...users, { id: 7, username: 'bob', local: true }] }).ctx, args),
      ).rejects.toThrow(/2 accounts are named "bob"/);
      await expect(
        groupCreate.plan(system({ 'user.query': [users[0], { username: 'bob', local: true }] }).ctx, args),
      ).rejects.toThrow(/Account "bob" is listed with no id/);
    });

    it('fails when the accounts could not be read at all', async () => {
      const failing = failingSystem({ 'privilege.query': privileges }, { 'user.query': { reason: 'denied' } });
      await expect(groupCreate.plan(failing.ctx, args)).rejects.toThrow(
        'The accounts named could not be read (user.query failed: denied)',
      );
      await expect(groupCreate.plan(system({ 'user.query': {} }).ctx, args)).rejects.toThrow(
        /user.query did not answer with a list/,
      );
    });

    it('fails on a name an existing group has, naming it', async () => {
      await expect(groupCreate.plan(afterCreate().ctx, args)).rejects.toThrow(
        'A group named "projects" already exists on this system (id 21, gid 3005)',
      );
      const [, step] = await groupCreate.plan(system().ctx, args);
      expect(step.description).toContain('No group named "projects" exists on this system now.');
    });

    it('states rather than fails when the existing groups could not be read', async () => {
      const failing = failingSystem({ 'user.query': users, 'privilege.query': privileges }, { 'group.query': new Error('busy') });
      const [, step] = await groupCreate.plan(failing.ctx, args);
      expect(step.description).toContain(
        'Whether a group named "projects" already exists could not be read (group.query failed: busy).',
      );
      const [, notList] = await groupCreate.plan(system({ 'group.query': 1 }).ctx, args);
      expect(notList.description).toContain('(group.query did not answer with a list)');
    });

    it('names every gid a privilege holds that no group has, since a new group could be given one', async () => {
      const [, step] = await groupCreate.plan(system().ctx, args);
      expect(step.description).toContain('Privileges name gid 3009 (privilege "Old Ops"), which no group on this system holds now');
      expect(step.description).toContain("A GROUP GIVEN ONE OF THOSE GIDS WOULD HOLD THAT PRIVILEGE'S ROLES");
      expect(step.description).not.toContain('544');
      const [, none] = await groupCreate.plan(system({ 'privilege.query': [privileges[0]] }).ctx, args);
      expect(none.description).toContain('No privilege names a local gid that no group holds.');
    });

    it('states rather than fails where the privileges could not be read in full', async () => {
      const failing = failingSystem({ 'user.query': users, 'group.query': [] }, { 'privilege.query': new Error('timeout') });
      const [, step] = await groupCreate.plan(failing.ctx, args);
      expect(step.description).toContain('could not be read (privilege.query failed: timeout)');
      expect(step.description).toContain("The result's `roles` says what the created group holds.");
      const [, notList] = await groupCreate.plan(system({ 'privilege.query': 'x' }).ctx, args);
      expect(notList.description).toContain('(privilege.query did not answer with a list)');
      const [, partial] = await groupCreate.plan(
        system({ 'privilege.query': [privileges[0], { id: 3, local_groups: 'x' }] }).ctx,
        args,
      );
      expect(partial.description).toContain('Not every privilege could be read, so whether one names a gid');
      const [, partialNamed] = await groupCreate.plan(
        system({ 'privilege.query': [{ id: 4, local_groups: ['junk', { gid: 'x', group: null }] }] }).ctx,
        args,
      );
      expect(partialNamed.description).toContain('gid unread (privilege "with id 4")');
      expect(partialNamed.description).toContain('Not every privilege could be read, so there may be others.');
      const [, nameless] = await groupCreate.plan(system({ 'privilege.query': [null] }).ctx, args);
      expect(nameless.description).toContain('Not every privilege could be read');
    });
  });

  describe('what it reports', () => {
    it('creates with exactly what the plan named, after resolving the members again', async () => {
      const { ctx, call, query } = afterCreate();
      const steps = await groupCreate.plan(system().ctx, args);
      await groupCreate.execute(ctx, args);
      expect(call).toHaveBeenCalledTimes(1);
      expect(call).toHaveBeenCalledWith(steps[1].method, steps[1].params);
      expect(query.mock.calls).toEqual([
        ['user.query', (steps[0].params as unknown[])[0]],
        ['group.query', (steps[2].params as unknown[])[0]],
      ]);
    });

    it('creates nothing where a member is gone since the plan', async () => {
      const { ctx, call } = afterCreate({ 'user.query': [users[0]] });
      await expect(groupCreate.execute(ctx, args)).rejects.toThrow(/No account named "bob"/);
      expect(call).not.toHaveBeenCalled();
    });

    it('reports the group read back, with the gid the system chose, through named fields', async () => {
      const result = await groupCreate.execute(afterCreate().ctx, args);
      expect(result).toEqual({
        requested: { name: 'projects', users: [5, 6], smb: false },
        group_id: 21,
        group: { id: 21, gid: 3005, name: 'projects', local: true, smb: false, users: [5, 6], roles: [] },
        read_error: null,
        confirmed: true,
      });
      expect(JSON.stringify(result)).not.toContain('sudo_commands');
    });

    it('reports roles a group inherited by its gid', async () => {
      const result = (await groupCreate.execute(
        afterCreate({ 'group.query': [{ ...created, roles: ['FULL_ADMIN'] }] }).ctx,
        args,
      )) as { group: { roles: unknown } };
      expect(result.group.roles).toEqual(['FULL_ADMIN']);
    });

    it('reads a record answering the create by its id', async () => {
      const result = await groupCreate.execute(afterCreate({ 'group.create': { id: 21 } }).ctx, args);
      expect(result).toMatchObject({ group_id: 21, confirmed: true });
    });

    it('reports a value stored as something else as unconfirmed, not as a success', async () => {
      for (const over of [{ smb: true }, { users: [5] }, { users: [5, 6, 7] }]) {
        const result = (await groupCreate.execute(afterCreate({ 'group.query': [{ ...created, ...over }] }).ctx, args)) as {
          confirmed: unknown;
        };
        expect(result.confirmed).toBe(false);
      }
    });

    it('is null rather than true where a value could not be read back', async () => {
      const result = (await groupCreate.execute(
        afterCreate({ 'group.query': [{ ...created, users: [5, 'x'], roles: ['A', 1] }] }).ctx,
        args,
      )) as { group: { users: unknown; roles: unknown }; confirmed: unknown };
      expect(result.group.users).toBeNull();
      expect(result.group.roles).toBeNull();
      expect(result.confirmed).toBeNull();
    });

    it('reports no group where the create named no id, the read failed, or listed none', async () => {
      for (const answer of [null, true, [21], {}]) {
        const result = await groupCreate.execute(afterCreate({ 'group.create': answer }).ctx, args);
        expect(result).toMatchObject({ group_id: null, group: null, read_error: null, confirmed: null });
      }
      const failing = failingSystem(
        { 'user.query': users, 'group.create': 21 },
        { 'group.query': new Error('gone') },
      );
      expect(await groupCreate.execute(failing.ctx, args)).toMatchObject({
        group_id: 21,
        group: null,
        read_error: 'gone',
        confirmed: null,
      });
      for (const listing of [[], 'x', [{ ...created, id: 22 }]]) {
        const result = await groupCreate.execute(afterCreate({ 'group.query': listing }).ctx, args);
        expect(result).toMatchObject({ group_id: 21, group: null, read_error: null, confirmed: null });
      }
    });
  });
});
