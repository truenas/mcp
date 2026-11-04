import { TrueNasApiError } from '@truenas/api-client';
import { describe, expect, it, vi } from 'vitest';
import { Observable, of, throwError } from 'rxjs';
import { Role } from '@/interfaces';
import { failingSystem } from '@/testing/fake-systems';
import { smbShareCreate } from '@/tools/index';

/**
 * `smb_share_create`'s tests live here rather than in `shares.spec.ts`, which is
 * the #87 split exception, checked: `shares.spec.ts` is 1,149 lines and this
 * block is several hundred more, so the merged file would cross 1,500. The split
 * is by tool, as `share-set-enabled.spec.ts` is.
 */

/** Every dataset as `pool.dataset.query` lists it with the walk on. */
const datasets = [
  { id: 'tank', mountpoint: '/mnt/tank' },
  { id: 'tank/projects', mountpoint: '/mnt/tank/projects' },
  { id: 'tank/vol', type: 'VOLUME', mountpoint: null },
  { id: 'tank/legacy', mountpoint: 'legacy' },
];

/** One SMB share already on the system. */
const existing = { id: 7, name: 'archive', path: '/mnt/tank/archive', enabled: true };

/** What `sharing.smb.create` answers with for the ordinary request below. */
const created = {
  id: 9,
  purpose: 'DEFAULT_SHARE',
  name: 'projects',
  path: '/mnt/tank/projects',
  enabled: true,
  comment: '',
  readonly: true,
  browsable: true,
  locked: false,
  audit: { enable: false },
  options: { hostsallow: [] },
};

/** The SMB service as `service.query` lists it; stopped and off at boot, as on a fresh install. */
const cifs = (state: unknown = 'STOPPED', enable: unknown = false) => ({
  id: 3,
  service: 'cifs',
  enable,
  state,
  pids: [],
});

/** The start's job as the client's tracking last reports it. */
const startJob = { id: 88, state: 'SUCCESS', error: null, result: true, time_finished: { $date: 1_756_000_000_000 } };

/**
 * A system answering from canned rows, failing the methods named in `failures`,
 * and correlating and following the start's job — which `fakeSystem` has no
 * seam for, since a job is a stream rather than a response.
 */
const system = (
  overrides: Partial<Record<string, unknown>> = {},
  failures: Partial<Record<string, unknown>> = {},
  job: { started?: Observable<number>; tracked?: Observable<unknown> } = {},
) => {
  const fake = failingSystem(
    {
      'pool.dataset.query': datasets,
      'sharing.smb.query': [existing],
      'sharing.smb.share_precheck': null,
      'sharing.smb.create': created,
      'service.query': [cifs()],
      'service.update': 3,
      ...overrides,
    },
    failures,
  );
  const start = vi.fn(() => job.started ?? of(88));
  const track = vi.fn(() => job.tracked ?? of(startJob));
  Object.assign(fake.ctx.system.client.api as unknown as Record<string, unknown>, {
    callAndGetJobId: start,
    trackJob: track,
  });
  return { ...fake, start, track };
};

const args = { name: 'projects', path: '/mnt/tank/projects', readonly: true };

describe('smb_share_create', () => {
  it('is a reversible mutating tool needing the sharing role', () => {
    expect(smbShareCreate).toMatchObject({
      name: 'smb_share_create',
      mutating: true,
      destructiveness: 'reversible',
      requiredRole: Role.Sharing,
    });
  });

  it('requires name and path, and its schema takes DEFAULT_SHARE alone and no options or audit', () => {
    const schema = smbShareCreate.inputSchema as {
      properties: Record<string, { enum?: unknown[] }>;
      required: string[];
    };
    expect(schema.required).toEqual(['name', 'path']);
    expect(schema.properties['purpose'].enum).toEqual(['DEFAULT_SHARE']);
    expect(Object.keys(schema.properties)).not.toContain('options');
    expect(Object.keys(schema.properties)).not.toContain('audit');
  });

  it('says what undoing it takes, and does not claim the ACL is left unchanged', () => {
    const description = smbShareCreate.description;
    expect(description).toContain('NO TOOL IN THIS CATALOG DELETES AN SMB SHARE');
    expect(description).toContain('`share_set_enabled`');
    expect(description).toContain('`share_access`');
    expect(description).toContain(
      "This tool does not ask for any change to the dataset's ACL or permissions",
    );
    expect(description).toContain('(unconfirmed)');
    expect(description).not.toMatch(/leaves? the (dataset's )?ACL unchanged|ACL is (left )?unchanged/);
  });

  it('normalizes args: keeps the settings, drops purpose and unknown keys', () => {
    expect(
      smbShareCreate.normalizeArgs?.({ ...args, purpose: 'DEFAULT_SHARE', systems: 'all' }),
    ).toEqual(args);
  });

  describe('argument validation', () => {
    const reject = (bad: Record<string, unknown>, message: RegExp) =>
      expect(() => smbShareCreate.normalizeArgs?.(bad)).toThrow(message);

    it('refuses options and audit by name rather than dropping them', () => {
      reject({ ...args, options: {} }, /"options" is not accepted by this tool/);
      reject({ ...args, audit: { enable: true } }, /"audit" is not accepted by this tool/);
    });

    it('refuses every purpose but DEFAULT_SHARE', () => {
      for (const purpose of ['LEGACY_SHARE', 'TIMEMACHINE_SHARE', 'EXTERNAL_SHARE', 'default_share', 1]) {
        reject({ ...args, purpose }, /"purpose" may only be "DEFAULT_SHARE"/);
      }
    });

    it('requires a non-empty name and an absolute path', () => {
      reject({ path: args.path }, /"name" is required/);
      reject({ name: 'projects' }, /"path" is required/);
      reject({ ...args, name: '' }, /"name" must be a non-empty string/);
      reject({ ...args, name: 3 }, /"name" must be a non-empty string/);
      reject({ ...args, path: 'tank/projects' }, /"path" must be an absolute path/);
      reject({ ...args, path: 7 }, /"path" must be an absolute path/);
    });

    it('refuses a path not written plainly, which would be compared to the wrong mountpoint', () => {
      for (const path of [
        '/mnt/tank/../../etc',
        '/mnt/tank/../other/data',
        '/mnt/tank/./projects',
        '/mnt/tank/..',
        '/mnt/tank//projects',
        '/mnt//tank/projects',
        '/mnt/tank/projects/',
        '/',
      ]) {
        reject({ ...args, path }, /"path" must be written plainly: no empty, "." or ".." segment and no trailing slash/);
      }
      // A dot inside a name is an ordinary directory name.
      expect(smbShareCreate.normalizeArgs?.({ ...args, path: '/mnt/tank/projects/.hidden..x' })).toMatchObject({
        path: '/mnt/tank/projects/.hidden..x',
      });
    });

    it('refuses EXTERNAL, which belongs to a preset this tool does not create', () => {
      reject({ ...args, path: 'EXTERNAL' }, /"path" may not be "EXTERNAL"/);
    });

    it('coerces nothing into a boolean or a comment', () => {
      for (const key of ['readonly', 'browsable', 'enabled']) {
        reject({ ...args, [key]: 'false' }, new RegExp(`"${key}" must be a boolean`));
      }
      reject({ ...args, comment: 5 }, /"comment" must be a string/);
    });

    it('executes nothing when an argument is unreadable', async () => {
      const { ctx, query, call } = system();
      await expect(smbShareCreate.execute(ctx, { ...args, purpose: 'LEGACY_SHARE' })).rejects.toThrow(
        /"purpose" may only be/,
      );
      expect(query).not.toHaveBeenCalled();
      expect(call).not.toHaveBeenCalled();
    });
  });

  describe('the plan it returns', () => {
    it('is the create first, sending DEFAULT_SHARE and exactly the settings passed', async () => {
      const steps = await smbShareCreate.plan(system().ctx, args);
      expect(steps.map((step) => step.method)).toEqual([
        'sharing.smb.create',
        'service.control',
        'service.update',
        'service.query',
        'smb.config',
      ]);
      expect(steps[0].method).toBe('sharing.smb.create');
      expect(steps[0].params).toEqual([
        { purpose: 'DEFAULT_SHARE', name: 'projects', path: '/mnt/tank/projects', readonly: true },
      ]);
      expect(steps[0].description).toContain(
        'Create an SMB share with purpose "DEFAULT_SHARE", name "projects", path "/mnt/tank/projects", readonly true.',
      );
    });

    it("names the dataset whose mountpoint the path is", async () => {
      const [step] = await smbShareCreate.plan(system().ctx, args);
      expect(step.description).toContain('Path "/mnt/tank/projects" is the mountpoint of dataset "tank/projects".');
      // A mountpoint the system reports with a trailing slash names the same directory.
      const [slashed] = await smbShareCreate.plan(
        system({ 'pool.dataset.query': [{ id: 'tank/projects', mountpoint: '/mnt/tank/projects/' }] }).ctx,
        args,
      );
      expect(slashed.description).toContain('is the mountpoint of dataset "tank/projects"');
    });

    it('names the deepest dataset a subdirectory sits inside, and does not refuse it', async () => {
      const [step] = await smbShareCreate.plan(system().ctx, { ...args, path: '/mnt/tank/projects/q3' });
      expect(step.description).toContain(
        'Path "/mnt/tank/projects/q3" is a directory inside dataset "tank/projects", which is mounted at "/mnt/tank/projects"',
      );
      expect(step.description).toContain('whether the directory exists is not checked here');
    });

    it('fails on a path that is no dataset’s mountpoint and inside none, naming it', async () => {
      for (const path of ['/srv/data', '/mnt/tankette', '/mnt']) {
        await expect(smbShareCreate.plan(system().ctx, { ...args, path })).rejects.toThrow(
          new RegExp(`Path "${path}" is not the mountpoint of any dataset this system lists, and not inside one`),
        );
      }
    });

    it('reads every dataset, with the walk on and no filter, to compare mountpoints itself', async () => {
      const { ctx, query } = system();
      await smbShareCreate.plan(ctx, args);
      expect(query).toHaveBeenCalledWith('pool.dataset.query', [], {
        extra: { retrieve_children: true, properties: [] },
      });
    });

    it('counts a dataset row it could not read, rather than letting the parent stand unqualified', async () => {
      const rows = [{ id: 'tank', mountpoint: '/mnt/tank' }, { mountpoint: '/mnt/tank/projects' }, 'junk'];
      const [step] = await smbShareCreate.plan(system({ 'pool.dataset.query': rows }).ctx, args);
      expect(step.description).toContain('is a directory inside dataset "tank"');
      expect(step.description).toContain(
        '2 datasets could not be read, so the path may belong to one of them rather than to the dataset named.',
      );
      await expect(
        smbShareCreate.plan(system({ 'pool.dataset.query': [{ mountpoint: '/mnt/x' }] }).ctx, {
          ...args,
          path: '/srv/x',
        }),
      ).rejects.toThrow(/1 dataset could not be read, and so could not be compared/);
    });

    it('counts a filesystem reporting no mountpoint as unread, and a volume as nothing to compare', async () => {
      // A locked filesystem under the path is the deepest dataset there, so
      // naming its parent alone would point the approver at the wrong ACL.
      const rows = [
        { id: 'tank', type: 'FILESYSTEM', mountpoint: '/mnt/tank' },
        { id: 'tank/secret', type: 'FILESYSTEM', mountpoint: null },
        { id: 'tank/unknown', mountpoint: null },
        { id: 'tank/vol', type: 'VOLUME', mountpoint: null },
      ];
      const [step] = await smbShareCreate.plan(system({ 'pool.dataset.query': rows }).ctx, {
        ...args,
        path: '/mnt/tank/secret',
      });
      expect(step.description).toContain('is a directory inside dataset "tank"');
      expect(step.description).toContain('2 datasets could not be read, so the path may belong to one of them');
      const [clean] = await smbShareCreate.plan(system().ctx, args);
      expect(clean.description).not.toContain('could not be read, so the path');
    });

    it('fails, naming why, when the datasets could not be read at all', async () => {
      const failing = failingSystem(
        { 'sharing.smb.query': [], 'sharing.smb.share_precheck': null },
        { 'pool.dataset.query': { reason: 'pool is exporting' } },
      );
      await expect(smbShareCreate.plan(failing.ctx, args)).rejects.toThrow(
        /Which dataset path "\/mnt\/tank\/projects" belongs to could not be read \(pool.dataset.query failed: pool is exporting\)/,
      );
      await expect(
        smbShareCreate.plan(system({ 'pool.dataset.query': { rows: [] } }).ctx, args),
      ).rejects.toThrow(/pool.dataset.query did not answer with a list/);
    });

    it('says the path becomes reachable, points at share_access, and settles nothing about the ACL', async () => {
      const [step] = await smbShareCreate.plan(system().ctx, args);
      expect(step.description).toContain(
        "Path \"/mnt/tank/projects\" becomes reachable over SMB by whoever the dataset's ACL admits",
      );
      expect(step.description).toContain('`share_access` reports who that is');
      expect(step.description).toContain(
        "does not ask for any change to the dataset's ACL or permissions; whether the system changes them on its own is (unconfirmed).",
      );
    });

    it('names the settings it leaves to the system, and only those', async () => {
      const [step] = await smbShareCreate.plan(system().ctx, args);
      expect(step.description).toContain(
        "Not sent, and so left to the system's defaults, which are not read here: comment, browsable, enabled.",
      );
      const [all] = await smbShareCreate.plan(system().ctx, {
        ...args,
        comment: '',
        browsable: false,
        enabled: true,
      });
      expect(all.description).not.toContain('Not sent');
      expect(all.description).toContain('comment "", readonly true, browsable false, enabled true.');
    });

    it('names an existing share whose name matches ignoring case', async () => {
      const clash = { id: 4, name: 'Projects', path: '/mnt/tank/old' };
      const [step] = await smbShareCreate.plan(
        system({ 'sharing.smb.query': [existing, clash] }).ctx,
        args,
      );
      expect(step.description).toContain(
        '1 other SMB share already has this name, ignoring letter case: "Projects" (id 4, path "/mnt/tank/old").',
      );
      expect(step.description).toContain('whether the system refuses this one is (unconfirmed)');
      expect(step.description).not.toContain('"archive"');
    });

    it('says no other share has the name, and counts one whose name it could not read', async () => {
      const [clear] = await smbShareCreate.plan(system().ctx, args);
      expect(clear.description).toContain('No other SMB share on this system has this name in any letter case.');
      const [unread] = await smbShareCreate.plan(
        system({ 'sharing.smb.query': [existing, { id: 5, name: '' }, 'junk'] }).ctx,
        args,
      );
      expect(unread.description).toContain('2 other SMB shares reported no name this tool could read.');
    });

    it('states rather than fails when the existing shares could not be read', async () => {
      const failing = failingSystem(
        { 'pool.dataset.query': datasets, 'sharing.smb.share_precheck': null },
        { 'sharing.smb.query': new Error('SMB service is not running') },
      );
      const [step] = await smbShareCreate.plan(failing.ctx, args);
      expect(step.description).toContain(
        'Whether another SMB share already has this name could not be read (sharing.smb.query failed: SMB service is not running).',
      );
      const [notList] = await smbShareCreate.plan(system({ 'sharing.smb.query': 3 }).ctx, args);
      expect(notList.description).toContain('(sharing.smb.query did not answer with a list)');
    });

    it('runs the pre-check with the share name and says it accepted', async () => {
      const { ctx, call } = system();
      const [step] = await smbShareCreate.plan(ctx, args);
      expect(call).toHaveBeenCalledWith('sharing.smb.share_precheck', [{ name: 'projects' }]);
      expect(step.description).toContain(
        "The system's own SMB share pre-check (sharing.smb.share_precheck) accepted it; what that check covers is (unconfirmed).",
      );
    });

    it('fails the plan with the reason when the pre-check refuses', async () => {
      const failing = failingSystem(
        { 'pool.dataset.query': datasets, 'sharing.smb.query': [] },
        { 'sharing.smb.share_precheck': { reason: 'a share with this name already exists' } },
      );
      await expect(smbShareCreate.plan(failing.ctx, args)).rejects.toThrow(
        "The system's SMB share pre-check refused this share: a share with this name already exists",
      );
    });

    it('does not fail the plan when the pre-check cannot be called, and says it was not run', async () => {
      const failing = failingSystem(
        { 'pool.dataset.query': datasets, 'sharing.smb.query': [] },
        { 'sharing.smb.share_precheck': { errname: 'ENOMETHOD', reason: 'Method does not exist' } },
      );
      const [step] = await smbShareCreate.plan(failing.ctx, args);
      expect(step.description).toContain(
        'could not be called — this system has no such method — so it was not run.',
      );
    });

    it('reads the error the client really rejects with as no such method, not as a refusal', async () => {
      const failing = failingSystem(
        { 'pool.dataset.query': datasets, 'sharing.smb.query': [] },
        {
          'sharing.smb.share_precheck': new TrueNasApiError(
            { code: -32601, message: 'Method does not exist' },
            'sharing.smb.share_precheck',
          ),
        },
      );
      const [step] = await smbShareCreate.plan(failing.ctx, args);
      expect(step.description).toContain(
        'could not be called — this system has no such method — so it was not run.',
      );
    });
  });

  describe('the accounts the share is meant for (truenas-mcp#35)', () => {
    /** Every account on the system; the fake answers with all of them whatever the filter. */
    const users = [
      { id: 5, uid: 1001, username: 'alice', smb: true, locked: false, group: { id: 40 }, groups: [42] },
      { id: 6, uid: 1002, username: 'bob', smb: false, locked: false, group: { id: 41 }, groups: [] },
    ];
    const groups = [
      { id: 40, gid: 1001, name: 'alice' },
      { id: 41, gid: 1002, name: 'bob' },
      { id: 42, gid: 3000, name: 'staff' },
    ];
    const acl = {
      acltype: 'NFS4',
      trivial: false,
      uid: 0,
      gid: 0,
      user: 'root',
      group: 'wheel',
      acl: [{ tag: 'GROUP', id: 3000, who: 'staff', type: 'ALLOW', perms: { BASIC: 'MODIFY' }, flags: { BASIC: 'INHERIT' } }],
    };
    const withAccounts = (overrides: Partial<Record<string, unknown>> = {}) =>
      system({ 'user.query': users, 'group.query': groups, 'filesystem.getacl': acl, ...overrides });

    it('keeps the accounts through normalization, and refuses a list it cannot weigh', () => {
      expect(smbShareCreate.normalizeArgs?.({ ...args, accounts: ['alice'] })).toEqual({
        ...args,
        accounts: ['alice'],
      });
      const many = Array.from({ length: 21 }, (_, index) => `user${index}`);
      for (const accounts of [[], 'alice', ['alice', ''], ['alice', 3], ['alice', 'alice'], many]) {
        expect(() => smbShareCreate.normalizeArgs?.({ ...args, accounts })).toThrow(
          /"accounts" must be a list of 1 to 20 distinct usernames/,
        );
      }
    });

    it('names which accounts the share will not admit, and why', async () => {
      const [step] = await smbShareCreate.plan(withAccounts().ctx, {
        ...args,
        accounts: ['alice', 'bob', 'carol'],
      });
      expect(step.description).toContain('Of the 3 accounts this share is meant for, 1 is known to be refused:');
      expect(step.description).toContain(
        '"alice" is admitted to read (filesystem ACL entry 1 (GROUP staff: ALLOW MODIFY) allows it), ' +
          'but NOT to write: the share will be served read-only',
      );
      expect(step.description).toContain(
        '"bob" WILL NOT BE ADMITTED: account "bob" is not allowed to use SMB (its smb flag is false). ' +
          'In the TrueNAS web UI, open Credentials > Users (/ui/credentials/users?username=bob) and, for the account "bob",',
      );
      // An unlisted account may be a directory-service one, so it is not called refused.
      expect(step.description).toContain(
        '"carol": whether the share admits it could not be established (the system lists no account named ' +
          '"carol" (accounts from a directory service are not searched), so it was not weighed)',
      );
      expect(step.description).toContain('The share-level ACL is NOT weighed');
      expect(step.description).toContain('They are for the share switched on: `enabled` was not sent');
      // The accounts are the plan's alone and are not sent.
      expect(step.params).toEqual([
        { purpose: 'DEFAULT_SHARE', name: 'projects', path: '/mnt/tank/projects', readonly: true },
      ]);
    });

    it('refuses every account where the share is created switched off', async () => {
      const [step] = await smbShareCreate.plan(withAccounts().ctx, {
        ...args,
        enabled: false,
        accounts: ['alice', 'carol'],
      });
      expect(step.description).toContain('2 are known to be refused');
      expect(step.description).toContain(
        '"alice" WILL NOT BE ADMITTED: the share will be created switched off (enabled false)',
      );
      expect(step.description).toContain(
        '"carol" WILL NOT BE ADMITTED: the share will be created switched off (enabled false)',
      );
      const [on] = await smbShareCreate.plan(withAccounts().ctx, { ...args, enabled: true, accounts: ['alice'] });
      expect(on.description).not.toContain('They are for the share switched on');
    });

    it('names a locked account as refused', async () => {
      const locked = users.map((row) => (row.username === 'alice' ? { ...row, locked: true } : row));
      const [step] = await smbShareCreate.plan(withAccounts({ 'user.query': locked }).ctx, {
        ...args,
        accounts: ['alice'],
      });
      expect(step.description).toContain('"alice" WILL NOT BE ADMITTED: account "alice" is locked');
    });

    it('reads the ACL on the path being shared', async () => {
      const { ctx, call } = withAccounts();
      await smbShareCreate.plan(ctx, { ...args, accounts: ['alice'] });
      expect(call).toHaveBeenCalledWith('filesystem.getacl', ['/mnt/tank/projects', true, true]);
    });

    it('leaves writing unestablished where readonly is not sent, since the default is not read', async () => {
      const [step] = await smbShareCreate.plan(withAccounts().ctx, {
        name: 'projects',
        path: '/mnt/tank/projects',
        accounts: ['alice'],
      });
      expect(step.description).toContain('none is known to be refused');
      expect(step.description).toContain(
        "and whether it may write could not be established (whether the share will be read-only is the system's default, which is not read here)",
      );
      const [writable] = await smbShareCreate.plan(withAccounts().ctx, { ...args, readonly: false, accounts: ['alice'] });
      expect(writable.description).toContain('allows it), and to write.');
    });

    it('states rather than fails when the ACL could not be read', async () => {
      const failing = failingSystem(
        {
          'pool.dataset.query': datasets,
          'sharing.smb.query': [],
          'sharing.smb.share_precheck': null,
          'user.query': users,
          'group.query': groups,
        },
        { 'filesystem.getacl': { reason: 'No such file or directory' } },
      );
      const [step] = await smbShareCreate.plan(failing.ctx, { ...args, accounts: ['alice'] });
      expect(step.description).toContain(
        '"alice": whether the share admits it could not be established (the filesystem ACL could not be read: No such file or directory)',
      );
    });

    it('states an account that could not be read as unestablished, not as refused', async () => {
      const failing = failingSystem(
        { 'pool.dataset.query': datasets, 'sharing.smb.query': [], 'sharing.smb.share_precheck': null, 'filesystem.getacl': acl },
        { 'user.query': { reason: 'Not authorized' } },
      );
      const [step] = await smbShareCreate.plan(failing.ctx, { ...args, accounts: ['alice'] });
      expect(step.description).toContain('none is known to be refused');
      expect(step.description).toContain('"alice": whether the share admits it could not be established (the account could not be read: Not authorized)');
    });

    it('reads no account and no ACL where none is named', async () => {
      const { ctx, query, call } = withAccounts();
      const [step] = await smbShareCreate.plan(ctx, args);
      expect(query).not.toHaveBeenCalledWith('user.query', expect.anything());
      expect(call).not.toHaveBeenCalledWith('filesystem.getacl', expect.anything());
      expect(step.description).not.toContain('meant for');
    });
  });

  describe('a refusal while the system has no SMB user yet (truenas-mcp#35)', () => {
    const refusal = { reason: 'TrueNAS server must be joined to a directory service or have at least one local SMB user' };
    const admin = { username: 'admin', smb: false, local: true };

    it('says so plainly in the plan, and where to go next', async () => {
      const failing = failingSystem(
        { 'pool.dataset.query': datasets, 'sharing.smb.query': [], 'user.query': [admin] },
        { 'sharing.smb.share_precheck': refusal },
      );
      const plan = smbShareCreate.plan(failing.ctx, args);
      await expect(plan).rejects.toThrow(
        "The system's SMB share pre-check refused this share. The refusal names an SMB user, and this " +
          'system lists no local account with SMB access yet',
      );
      await expect(smbShareCreate.plan(failing.ctx, args)).rejects.toThrow(
        /password and turns on its SMB access first .* open Credentials > Users \(\/ui\/credentials\/users\) and, for the account, selected in the list, .* The system said: TrueNAS server must be joined/,
      );
    });

    it('names the web UI page for each account the share is meant for (truenas-mcp#38)', async () => {
      const none = failingSystem({ 'user.query': [admin] }, { 'sharing.smb.create': refusal });
      const refused = smbShareCreate.execute(none.ctx, { ...args, accounts: ['alice', 'bob smith'] });
      await expect(refused).rejects.toThrow(
        /\(\/ui\/credentials\/users\?username=alice\) and, for the account "alice", edit it, set a password .*tick "SMB Access"/,
      );
      await expect(smbShareCreate.execute(none.ctx, { ...args, accounts: ['alice', 'bob smith'] })).rejects.toThrow(
        '(/ui/credentials/users?username=bob%20smith) and, for the account "bob smith"',
      );
    });

    it('passes the refusal through as worded where an SMB user exists or the users could not all be read', async () => {
      for (const rows of [[{ username: 'alice', smb: true, local: true }], [admin, 'junk'], [{ username: 'x' }], { rows: [] }]) {
        const failing = failingSystem(
          { 'pool.dataset.query': datasets, 'sharing.smb.query': [], 'user.query': rows },
          { 'sharing.smb.share_precheck': refusal },
        );
        await expect(smbShareCreate.plan(failing.ctx, args)).rejects.toThrow(
          `The system's SMB share pre-check refused this share: ${refusal.reason}`,
        );
      }
      const unread = failingSystem(
        { 'pool.dataset.query': datasets, 'sharing.smb.query': [] },
        { 'sharing.smb.share_precheck': refusal, 'user.query': new Error('Not authorized') },
      );
      await expect(smbShareCreate.plan(unread.ctx, args)).rejects.toThrow(
        `The system's SMB share pre-check refused this share: ${refusal.reason}`,
      );
    });

    it('does not reword a refusal for another reason, even where the system has no SMB user', async () => {
      // A system joined to a directory service needs no local SMB user, and its
      // refusals for other reasons must reach the caller as worded.
      const taken = { reason: 'Share with this name already exists' };
      const { ctx, query } = failingSystem(
        { 'pool.dataset.query': datasets, 'sharing.smb.query': [], 'user.query': [admin] },
        { 'sharing.smb.share_precheck': taken },
      );
      await expect(smbShareCreate.plan(ctx, args)).rejects.toThrow(
        `The system's SMB share pre-check refused this share: ${taken.reason}`,
      );
      expect(query).not.toHaveBeenCalledWith('user.query', expect.anything());
      const create = failingSystem({ 'user.query': [admin] }, { 'sharing.smb.create': taken });
      await expect(smbShareCreate.execute(create.ctx, args)).rejects.toBe(taken);
    });

    it('says so plainly when the create itself refuses, and rethrows any other refusal as it was', async () => {
      const none = failingSystem({ 'user.query': [admin] }, { 'sharing.smb.create': refusal });
      await expect(smbShareCreate.execute(none.ctx, args)).rejects.toThrow(
        'The system refused to create the SMB share. The refusal names an SMB user',
      );
      const some = failingSystem(
        { 'user.query': [{ username: 'alice', smb: true, local: true }] },
        { 'sharing.smb.create': refusal },
      );
      await expect(smbShareCreate.execute(some.ctx, args)).rejects.toBe(refusal);
    });
  });

  describe('what it reports', () => {
    it('makes exactly the calls the plan named, in its order, and no other', async () => {
      const { ctx, call, query, start } = system();
      const [create, startStep, bootStep, readStep, nameStep] = await smbShareCreate.plan(system().ctx, args);
      await smbShareCreate.execute(ctx, args);
      // The name read takes no params, which the client sends as none.
      expect(call.mock.calls).toEqual([
        [create.method, create.params],
        [bootStep.method, bootStep.params],
        [nameStep.method],
      ]);
      expect(nameStep.params).toEqual([]);
      expect(start.mock.calls).toEqual([[startStep.method, startStep.params]]);
      expect(start.mock.invocationCallOrder[0]).toBeGreaterThan(call.mock.invocationCallOrder[0]);
      expect(start.mock.invocationCallOrder[0]).toBeLessThan(call.mock.invocationCallOrder[1]);
      // The path check, the pre-check and the plan-time service read are the
      // plan's, not made again; the one read is the service after the calls.
      expect(query.mock.calls).toEqual([[readStep.method]]);
      expect(readStep.params).toEqual([[], {}]);
    });

    it('reads the share off the response through named fields, and confirms what was sent', async () => {
      const result = await smbShareCreate.execute(system().ctx, { ...args, start_service: false });
      expect(result).toEqual({
        requested: { purpose: 'DEFAULT_SHARE', name: 'projects', path: '/mnt/tank/projects', readonly: true },
        share: {
          id: 9,
          name: 'projects',
          path: '/mnt/tank/projects',
          purpose: 'DEFAULT_SHARE',
          enabled: true,
          comment: '',
          readonly: true,
          browsable: true,
          locked: false,
        },
        confirmed: true,
        smb_service: {
          service: 'cifs',
          start_service: false,
          start: null,
          start_on_boot_update: null,
          lookup: 'FOUND',
          read_error: null,
          state: 'STOPPED',
          start_on_boot: false,
          running: 'NO',
        },
        addresses: {
          windows: null,
          url: null,
          unavailable: 'the host this catalog is connected to the system over could not be read',
          by_name: null,
        },
      });
    });

    it('reports a value stored as something else as unconfirmed, not as a success', async () => {
      const result = (await smbShareCreate.execute(
        system({ 'sharing.smb.create': { ...created, readonly: false } }).ctx,
        args,
      )) as { confirmed: unknown };
      expect(result.confirmed).toBe(false);
      const renamed = (await smbShareCreate.execute(
        system({ 'sharing.smb.create': { ...created, name: 'Projects' } }).ctx,
        args,
      )) as { confirmed: unknown };
      expect(renamed.confirmed).toBe(false);
      const otherPurpose = (await smbShareCreate.execute(
        system({ 'sharing.smb.create': { ...created, purpose: 'LEGACY_SHARE' } }).ctx,
        args,
      )) as { confirmed: unknown };
      expect(otherPurpose.confirmed).toBe(false);
    });

    it('reads a comment cleared to "" back as itself, so clearing one is confirmable', async () => {
      const result = (await smbShareCreate.execute(system().ctx, { ...args, comment: '' })) as {
        share: { comment: unknown };
        confirmed: unknown;
      };
      expect(result.share.comment).toBe('');
      expect(result.confirmed).toBe(true);
    });

    it('is null rather than true where a value sent could not be read back', async () => {
      const result = (await smbShareCreate.execute(
        system({ 'sharing.smb.create': { ...created, readonly: 'yes' } }).ctx,
        args,
      )) as { share: { readonly: unknown }; confirmed: unknown };
      expect(result.share.readonly).toBeNull();
      expect(result.confirmed).toBeNull();
    });

    it('reports no share and no confirmation where the response is not a record', async () => {
      for (const response of [null, true, [created]]) {
        const result = await smbShareCreate.execute(system({ 'sharing.smb.create': response }).ctx, args);
        expect(result).toMatchObject({ share: null, confirmed: null });
      }
    });
  });

  describe('the SMB service behind the share (truenas-mcp#55)', () => {
    const planOf = async (
      rows: unknown,
      extra: Record<string, unknown> = {},
      failures: Partial<Record<string, unknown>> = {},
    ) => smbShareCreate.plan(system({ 'service.query': rows }, failures).ctx, { ...args, ...extra });

    it('keeps start_service through normalization only where it changes the request', () => {
      expect(smbShareCreate.normalizeArgs?.({ ...args, start_service: true })).toEqual(args);
      expect(smbShareCreate.normalizeArgs?.({ ...args, start_service: false })).toEqual({
        ...args,
        start_service: false,
      });
      expect(() => smbShareCreate.normalizeArgs?.({ ...args, start_service: 'no' })).toThrow(
        /"start_service" must be a boolean/,
      );
    });

    it('states a stopped service off at boot, then starts it and sets it to start at boot', async () => {
      const [create, start, boot, read] = await planOf([cifs()]);
      expect(create.description).toContain(
        'When this plan was made the SMB service (`cifs`) read as `STOPPED`, and it is NOT set to start at boot. ' +
          'The steps after this one start it now and set it to start at every boot, whatever this reading says',
      );
      expect(start).toMatchObject({ method: 'service.control', params: ['START', 'cifs'] });
      expect(start.description).toContain('Start the SMB service (`cifs`) so the share can be reached.');
      expect(start.description).toContain('for at most 30 seconds');
      expect(start.description).toContain('IF IT FAILS, THE SHARE IS STILL CREATED');
      expect(start.description).not.toContain('already read');
      expect(boot).toMatchObject({ method: 'service.update', params: ['cifs', { enable: true }] });
      expect(boot.description).toContain('Set the SMB service (`cifs`) to start at every boot');
      expect(boot.description).not.toContain('already read');
      expect(read.method).toBe('service.query');
      expect(read.description).toContain('after the calls above');
    });

    it('still sends both where the service already runs and starts at boot, and says so', async () => {
      const [create, start, boot] = await planOf([cifs('RUNNING', true)]);
      expect(create.description).toContain('read as `RUNNING`, and it IS set to start at boot.');
      expect(start.description).toContain(
        'It already read as `RUNNING`, and the start is still sent: whether the system treats the start of a running service as a no-op is (unconfirmed).',
      );
      expect(boot.description).toContain('It already read as set to start at boot, and the call is still sent.');
    });

    it('says the service is unknown, never running, where it could not be read', async () => {
      const [failed] = await planOf([], {}, { 'service.query': { reason: 'Not authorized' } });
      expect(failed.description).toContain(
        'The SMB service (`cifs`) could not be read when this plan was made (Not authorized), so whether ' +
          'it is running and whether it starts at boot are UNKNOWN — not assumed to be running.',
      );
      const [unlisted] = await planOf([{ service: 'nfs', state: 'RUNNING', enable: true }]);
      expect(unlisted.description).toContain('The system listed no `cifs` service when this plan was made');
      const [unread] = await planOf([cifs(7, 'yes')]);
      expect(unread.description).toContain(
        'reported no run state this tool could read, so whether it is running is UNKNOWN, and whether it starts at boot is UNKNOWN.',
      );
    });

    it('leaves the service alone where asked, and says plainly that nobody can connect yet', async () => {
      const steps = await planOf([cifs()], { start_service: false });
      expect(steps.map((step) => step.method)).toEqual(['sharing.smb.create', 'service.query', 'smb.config']);
      expect(steps[0].description).toContain('THE SMB SERVICE IS LEFT AS IT IS (`start_service` false).');
      expect(steps[0].description).toContain('NOBODY CAN CONNECT TO THIS SHARE UNTIL THE SMB SERVICE IS STARTED.');
      expect(steps[0].description).toContain('nobody can connect after a reboot until it is started again');
      expect(steps[0].description).toContain('`service_control` starts it');
    });

    it('says a running service left alone serves the share, and warns only where it will not come back', async () => {
      const [enabled] = await planOf([cifs('RUNNING', true)], { start_service: false });
      expect(enabled.description).toContain('The share can be reached while it keeps running.');
      expect(enabled.description).not.toContain('after a reboot');
      const [notAtBoot] = await planOf([cifs('RUNNING', false)], { start_service: false });
      expect(notAtBoot.description).toContain('nobody can connect after a reboot until it is started again');
    });

    it('summarises the share, the start and the boot setting as changes, and the read after as a check', async () => {
      const steps = await planOf([cifs()]);
      expect(steps.map(({ summary, kind }) => ({ summary, kind }))).toEqual([
        { summary: 'Share /mnt/tank/projects over SMB as "projects"', kind: 'change' },
        { summary: 'Start the SMB service', kind: 'change' },
        { summary: 'Set the SMB service to start at boot', kind: 'change' },
        { summary: 'Check the SMB service is running', kind: 'check' },
        { summary: "Check the system's NetBIOS name", kind: 'check' },
      ]);
      expect(steps.filter((step) => step.caution !== undefined)).toEqual([]);
    });

    it('cautions that nobody can connect where the service is left alone and not serving', async () => {
      const caution = async (rows: unknown) => (await planOf(rows, { start_service: false }))[0].caution;
      expect(await caution([cifs()])).toBe('The SMB service is stopped, so nobody can connect yet');
      expect(await caution([cifs('CRASHED')])).toBe(
        "Nobody can connect until the SMB service is running, and whether it is couldn't be read",
      );
      expect(await caution([cifs('RUNNING', false)])).toBe(
        'Nobody can connect after a reboot until the SMB service is started again',
      );
      expect(await caution([cifs('RUNNING', true)])).toBeUndefined();
      expect(await caution([cifs('RUNNING', 'yes')])).toBeUndefined();
    });

    it('does not call a state it has no reading of stopped or running when leaving it alone', async () => {
      for (const rows of [[cifs('CRASHED')], [cifs(null)], []]) {
        const [step] = await planOf(rows, { start_service: false });
        expect(step.description).toContain('WHETHER ANYONE CAN CONNECT TO THIS SHARE IS NOT ESTABLISHED');
        expect(step.description).not.toContain('NOBODY CAN CONNECT TO THIS SHARE UNTIL');
      }
    });

    it('reports the start, the boot setting and the service as read after them', async () => {
      const { ctx, query } = system();
      // The plan-time read said stopped; the read after the calls says running.
      query.mockImplementation(() => of([cifs('RUNNING', true)]));
      const result = (await smbShareCreate.execute(ctx, args)) as { smb_service: unknown };
      expect(result.smb_service).toEqual({
        service: 'cifs',
        start_service: true,
        start: {
          call_error: null,
          job_id: 88,
          ended: true,
          succeeded: true,
          job_state: 'SUCCESS',
          error: null,
          finished_at: '2025-08-24T01:46:40.000Z',
        },
        start_on_boot_update: { call_error: null },
        lookup: 'FOUND',
        read_error: null,
        state: 'RUNNING',
        start_on_boot: true,
        running: 'YES',
      });
    });

    it('keeps the share when the start or the boot setting fails, and reports why', async () => {
      const { ctx } = system(
        {},
        { 'service.update': { reason: 'Not authorized' } },
        { started: throwError(() => ({ reason: 'service.control refused' })) },
      );
      const result = (await smbShareCreate.execute(ctx, args)) as {
        share: unknown;
        smb_service: { start: unknown; start_on_boot_update: unknown; running: unknown };
      };
      expect(result.share).toMatchObject({ id: 9 });
      expect(result.smb_service.start).toEqual({
        call_error: 'service.control refused',
        job_id: null,
        ended: false,
        succeeded: null,
        job_state: null,
        error: null,
        finished_at: null,
      });
      expect(result.smb_service.start_on_boot_update).toEqual({ call_error: 'Not authorized' });
      expect(result.smb_service.running).toBe('NO');
    });

    it('sends no service call where told to leave it alone, and still reads it after', async () => {
      const { ctx, call, start, query } = system();
      await smbShareCreate.execute(ctx, { ...args, start_service: false });
      expect(start).not.toHaveBeenCalled();
      expect(call.mock.calls).toEqual([['sharing.smb.create', expect.anything()], ['smb.config']]);
      expect(query.mock.calls).toEqual([['service.query']]);
    });

    it('reports an unread or unfamiliar state as UNKNOWN, never as running', async () => {
      const failed = (await smbShareCreate.execute(
        system({}, { 'service.query': { reason: 'connection lost' } }).ctx,
        args,
      )) as { smb_service: unknown };
      expect(failed.smb_service).toMatchObject({
        lookup: 'UNREADABLE',
        read_error: 'connection lost',
        state: null,
        start_on_boot: null,
        running: 'UNKNOWN',
      });
      for (const rows of [[cifs('CRASHED')], [cifs(null)], []]) {
        const result = (await smbShareCreate.execute(system({ 'service.query': rows }).ctx, args)) as {
          smb_service: { running: unknown };
        };
        expect(result.smb_service.running).toBe('UNKNOWN');
      }
    });

    it('creates nothing about the service where the create itself refuses', async () => {
      const { ctx, start, query } = system({}, { 'sharing.smb.create': new Error('Path is locked') });
      await expect(smbShareCreate.execute(ctx, args)).rejects.toThrow('Path is locked');
      expect(start).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalledWith('service.query');
    });

    it('says in its description that a share is reachable only while the service runs', () => {
      expect(smbShareCreate.description).toContain('A SHARE IS ONLY REACHABLE WHILE THE SMB SERVICE (`cifs`) RUNS.');
      expect(smbShareCreate.description).toContain('`start_service: false`');
      expect(smbShareCreate.resultGuidance).toContain('A SHARE THAT EXISTS IS NOT A SHARE ANYONE CAN CONNECT TO.');
    });
  });

  describe('the addresses a computer opens the share on (truenas-mcp#56)', () => {
    // The fakes carry no `connection`, so this adds one, as `apps.spec.ts` does.
    const connected = (
      host: string | null,
      overrides: Partial<Record<string, unknown>> = {},
      failures: Partial<Record<string, unknown>> = {},
    ) => {
      const fake = system(overrides, failures);
      (fake.ctx.system.client as unknown as Record<string, unknown>)['connection'] = { hostname$: of(host) };
      return fake;
    };
    const addressesOf = async (ctx: ReturnType<typeof system>['ctx']) =>
      ((await smbShareCreate.execute(ctx, args)) as { addresses: unknown }).addresses;

    it('builds both addresses from the connected host, and the NetBIOS name beside them', async () => {
      const { ctx } = connected('192.168.1.20:443', { 'smb.config': { netbiosname: 'TRUENAS' } });
      expect(await addressesOf(ctx)).toEqual({
        windows: '\\\\192.168.1.20\\projects',
        url: 'smb://192.168.1.20/projects',
        unavailable: null,
        by_name: { name: 'TRUENAS', windows: '\\\\TRUENAS\\projects', url: 'smb://TRUENAS/projects' },
      });
    });

    it('builds the address from the name read back, never the one requested', async () => {
      const { ctx } = connected('nas.lan', { 'sharing.smb.create': { ...created, name: 'My Projects' } });
      expect(await addressesOf(ctx)).toMatchObject({
        windows: '\\\\nas.lan\\My Projects',
        url: 'smb://nas.lan/My%20Projects',
      });
      const none = connected('nas.lan', { 'sharing.smb.create': null, 'smb.config': { netbiosname: 'TRUENAS' } });
      expect(await addressesOf(none.ctx)).toEqual({
        windows: null,
        url: null,
        unavailable: 'the system reported no share name',
        by_name: null,
      });
    });

    it('gives no address over a tunnel, and still the NetBIOS name', async () => {
      const { ctx } = connected('127.0.0.1:8443', { 'smb.config': { netbiosname: 'TRUENAS' } });
      expect(await addressesOf(ctx)).toEqual({
        windows: null,
        url: null,
        unavailable:
          'this catalog reaches the system over 127.0.0.1, which is a tunnel or proxy on the computer ' +
          "running the catalog and not the system's own address",
        by_name: { name: 'TRUENAS', windows: '\\\\TRUENAS\\projects', url: 'smb://TRUENAS/projects' },
      });
    });

    it('still gives the address where the NetBIOS name could not be read, and no name', async () => {
      const { ctx } = connected('nas.lan', {}, { 'smb.config': new Error('denied') });
      expect(await addressesOf(ctx)).toMatchObject({ windows: '\\\\nas.lan\\projects', by_name: null });
    });

    it('tells the model to give these addresses and never build one', () => {
      expect(smbShareCreate.description).toContain('NEVER BUILD AN ADDRESS YOURSELF');
      expect(smbShareCreate.resultGuidance).toContain('NEVER BUILD AN ADDRESS YOURSELF');
      expect(smbShareCreate.resultGuidance).toContain("IT WORKS ONLY WHERE THE PERSON'S NETWORK RESOLVES THAT NAME");
    });
  });
});
