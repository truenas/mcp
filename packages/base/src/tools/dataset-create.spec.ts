import { describe, expect, it, vi } from 'vitest';
import { Observable, of, throwError } from 'rxjs';
import { failingSystem, fakeSystem } from '@/testing/fake-systems';
import { datasetCreate, listDatasets } from '@/tools/storage';

const GIB = 1024 ** 3;

describe('dataset_create', () => {
  /** The parent row, as `pool.dataset.query` answers for it. */
  const projects = (over: Record<string, unknown> = {}) => ({
    id: 'tank/projects',
    pool: 'tank',
    type: 'FILESYSTEM',
    encrypted: false,
    encryption_root: null,
    locked: false,
    ...over,
  });
  /** The entry the create answers with. */
  const created = {
    id: 'tank/projects/new',
    pool: 'tank',
    type: 'FILESYSTEM',
    mountpoint: '/mnt/tank/projects/new',
    used: { parsed: 98304 },
    available: { parsed: 1000000 },
    encryption_root: null,
    user_properties: { secret: 'not reported' },
  };
  const CHOICES = ['512', '4K', '128K', '1M'];
  const system = (over: Record<string, unknown> = {}) =>
    fakeSystem({
      'pool.dataset.query': [projects()],
      'pool.dataset.create': created,
      'pool.dataset.recordsize_choices': CHOICES,
      ...over,
    });
  const plan = (args: Record<string, unknown> = {}, over: Record<string, unknown> = {}) =>
    datasetCreate.plan(system(over).ctx, { name: 'tank/projects/new', ...args });
  const describeCreate = async (args: Record<string, unknown> = {}, over: Record<string, unknown> = {}) => {
    const steps = await plan(args, over);
    expect(steps).toHaveLength(1);
    return steps[0]?.description as string;
  };
  const normalize = (args: Record<string, unknown>) =>
    datasetCreate.normalizeArgs?.({ name: 'tank/projects/new', ...args });

  describe('arguments', () => {
    it('has no volume, encryption or ancestor arguments in its schema, and refuses each by name', () => {
      const schema = datasetCreate.inputSchema['properties'] as Record<string, unknown>;
      expect(Object.keys(schema)).toEqual([
        'name',
        'comments',
        'compression',
        'atime',
        'recordsize',
        'quota_bytes',
        'refquota_bytes',
        'share_type',
        'user',
        'group',
        'mode',
      ]);
      expect(datasetCreate.inputSchema['required']).toEqual(['name']);
      for (const key of [
        'type',
        'volsize',
        'encryption',
        'encryption_options',
        'inherit_encryption',
        'create_ancestors',
        'strip_acl',
        'uid',
        'gid',
      ]) {
        expect(() => normalize({ [key]: true })).toThrow(`"${key}" is not accepted by this tool`);
      }
      expect(() => normalize({ encryption_options: { passphrase: 'x' } })).toThrow('a secret argument');
    });

    it('requires a name under a parent, with no empty part', () => {
      expect(() => datasetCreate.normalizeArgs?.({})).toThrow('"name" is required');
      for (const name of ['tank', '/tank/new', 'tank/new/', 'tank//new']) {
        expect(() => datasetCreate.normalizeArgs?.({ name })).toThrow(`"${name}" is not a dataset name under a parent`);
      }
    });

    it('refuses a character outside the ZFS set, naming the set', () => {
      for (const leaf of ['new@snap', 'new#1', 'naïve', 'a*b']) {
        expect(() => datasetCreate.normalizeArgs?.({ name: `tank/${leaf}` })).toThrow(
          `"${leaf}" has a character ZFS does not accept in a dataset name; it accepts letters, digits, "_", "-", ` +
            '".", ":" and space',
        );
      }
      expect(normalize({})).toEqual({ name: 'tank/projects/new' });
      expect(datasetCreate.normalizeArgs?.({ name: 'tank/My Data_1.v2:x-y' })).toEqual({ name: 'tank/My Data_1.v2:x-y' });
    });

    it('refuses the names TrueNAS reserves', () => {
      for (const leaf of ['.ix-apps', 'ix-apps', 'ix-applications', '.system']) {
        expect(() => datasetCreate.normalizeArgs?.({ name: `tank/${leaf}` })).toThrow(
          `"${leaf}" is a name TrueNAS reserves for its own datasets`,
        );
      }
    });

    it('refuses . and .. as the new name, as dataset_rename does', () => {
      for (const leaf of ['.', '..']) {
        expect(() => datasetCreate.normalizeArgs?.({ name: `tank/${leaf}` })).toThrow(
          `"${leaf}" names a directory, not a dataset`,
        );
      }
    });

    it('checks compression and atime against the declared values', () => {
      expect(() => normalize({ compression: 'lz4' })).toThrow('"lz4" is not a value of `compression`');
      expect(() => normalize({ atime: 'YES' })).toThrow('"YES" is not a value of `atime`; it accepts ON, OFF, INHERIT');
      expect(() => normalize({ atime: 'constructor' })).toThrow('"constructor" is not a value of `atime`');
      expect(normalize({ compression: 'ZSTD', atime: 'OFF' })).toEqual({
        name: 'tank/projects/new',
        compression: 'ZSTD',
        atime: 'OFF',
      });
    });

    it('takes limits as whole bytes and the four share types only', () => {
      for (const bad of [-1, 1.5, '10']) {
        expect(() => normalize({ quota_bytes: bad })).toThrow('"quota_bytes" must be a whole number of bytes');
      }
      expect(() => normalize({ refquota_bytes: null })).toThrow('"refquota_bytes" must be a whole number of bytes');
      for (const shareType of ['MULTIPROTOCOL', 'apps', 'smb']) {
        expect(() => normalize({ share_type: shareType })).toThrow(
          '"share_type" must be one of GENERIC, SMB, NFS, APPS; MULTIPROTOCOL is not sent by this tool',
        );
      }
      expect(normalize({ share_type: 'APPS' })).toEqual({ name: 'tank/projects/new', share_type: 'APPS' });
      expect(() => normalize({ comments: 3 })).toThrow('"comments" must be text');
      expect(() => normalize({ recordsize: '' })).toThrow('"recordsize" must be a size');
      expect(normalize({ quota_bytes: 0, refquota_bytes: GIB, share_type: 'SMB', comments: '', recordsize: '1M' })).toEqual({
        name: 'tank/projects/new',
        comments: '',
        recordsize: '1M',
        quota_bytes: 0,
        refquota_bytes: GIB,
        share_type: 'SMB',
      });
    });

    it('refuses a limit under 1 GiB other than 0, which TrueNAS refuses on a create', async () => {
      for (const key of ['quota_bytes', 'refquota_bytes']) {
        const kind = key.replace('_bytes', '');
        for (const small of [1, 536870912, GIB - 1]) {
          expect(() => normalize({ [key]: small })).toThrow(
            `TrueNAS refuses a \`${kind}\` under ${GIB} bytes (1 GiB) on a new dataset (read from the TrueNAS ` +
              'implementation, not this API surface). Pass 0 for no limit, or 1073741824 or more',
          );
        }
        await expect(plan({ [key]: 536870912 })).rejects.toThrow(`"${key}" is 536870912 bytes (512 MiB)`);
        expect(normalize({ [key]: GIB })).toEqual({ name: 'tank/projects/new', [key]: GIB });
        expect(normalize({ [key]: 0 })).toEqual({ name: 'tank/projects/new', [key]: 0 });
      }
    });

    it('refuses atime beside the share types whose preset sets it off', () => {
      for (const shareType of ['NFS', 'APPS']) {
        expect(() => normalize({ atime: 'ON', share_type: shareType })).toThrow(
          `"atime" cannot be set with share_type ${shareType}, which sets it off and drops a requested value`,
        );
      }
      expect(normalize({ atime: 'ON', share_type: 'SMB' })).toEqual({
        name: 'tank/projects/new',
        atime: 'ON',
        share_type: 'SMB',
      });
    });

    it('says who each share type admits, and when to choose APPS', () => {
      for (const text of [
        'GENERIC, the default, applies no ACL and does not take the parent\'s',
        'take the entries the parent\'s ACL passes down when the parent carries an NFSv4 ACL beyond its mode',
        'the group `builtin_users` with modify rights',
        'APPS also gives the built-in `apps` user modify rights',
        'CHOOSE APPS FOR A FOLDER AN INSTALLED APP MUST READ OR WRITE',
        'THE PLAN STATES WHO WILL BE ABLE TO REACH THE DATASET',
      ]) {
        expect(datasetCreate.description).toContain(text);
      }
    });

    it('is a full-access, reversible mutation whose description says nothing deletes a dataset', () => {
      expect(datasetCreate.mutating).toBe(true);
      expect(datasetCreate.destructiveness).toBe('reversible');
      expect(datasetCreate.description).toContain('NO TOOL IN THIS CATALOG DELETES A DATASET');
      expect(datasetCreate.description).not.toContain(datasetCreate.resultGuidance as string);
    });
  });

  describe('plan', () => {
    it('is one create step sending type FILESYSTEM and only what was passed', async () => {
      const steps = await plan({ compression: 'LZ4', quota_bytes: 2 * GIB, share_type: 'NFS' });
      expect(steps).toEqual([
        expect.objectContaining({
          method: 'pool.dataset.create',
          params: [{ name: 'tank/projects/new', type: 'FILESYSTEM', compression: 'LZ4', quota: 2 * GIB, share_type: 'NFS' }],
        }),
      ]);
      const [bare] = await plan();
      expect(bare?.params).toEqual([{ name: 'tank/projects/new', type: 'FILESYSTEM' }]);
    });

    it.each([
      [{}, 'Create dataset tank/projects/new'],
      [{ share_type: 'GENERIC' }, 'Create dataset tank/projects/new'],
      [{ share_type: 'SMB' }, 'Create dataset tank/projects/new, set up for SMB sharing'],
      [{ share_type: 'NFS' }, 'Create dataset tank/projects/new, set up for NFS sharing'],
      [{ share_type: 'APPS' }, 'Create dataset tank/projects/new, set up for apps'],
    ])('summarises the step as a change, with what it is set up for: %o', async (over, summary) => {
      const [step] = await datasetCreate.plan(system().ctx, { name: 'tank/projects/new', ...over });
      expect(step).toMatchObject({ summary, kind: 'change' });
      expect(step).not.toHaveProperty('caution');
    });

    it('the step is the call execute makes', async () => {
      const args = { name: 'tank/projects/new', atime: 'OFF', refquota_bytes: 0 };
      const [step] = await datasetCreate.plan(system().ctx, args);
      const { ctx, call } = system();
      await datasetCreate.execute(ctx, args);
      expect(call).toHaveBeenCalledWith('pool.dataset.create', step?.params);
    });

    it('reads the parent by id with the encryption properties, and the name with none', async () => {
      const { ctx, query } = system();
      await datasetCreate.plan(ctx, { name: 'tank/projects/new' });
      expect(query).toHaveBeenNthCalledWith(1, 'pool.dataset.query', [['id', '=', 'tank/projects']], {
        extra: { retrieve_children: false, properties: ['encryption', 'encryptionroot', 'keystatus'] },
      });
      expect(query).toHaveBeenNthCalledWith(2, 'pool.dataset.query', [['id', '=', 'tank/projects/new']], {
        extra: { retrieve_children: false, properties: [] },
      });
    });

    it('fails naming a parent the response does not list, compared on the id', async () => {
      await expect(plan({}, { 'pool.dataset.query': [projects({ id: 'tank/other' }), 'junk'] })).rejects.toThrow(
        'Parent dataset "tank/projects" does not exist on this system, and this tool does not create it',
      );
      const failing = failingSystem({}, { 'pool.dataset.query': new Error('busy') });
      await expect(datasetCreate.plan(failing.ctx, { name: 'tank/projects/new' })).rejects.toThrow(
        'Parent dataset "tank/projects" could not be read (pool.dataset.query failed: busy), so nothing is planned',
      );
    });

    it('fails where the name already exists, or where that could not be read', async () => {
      await expect(plan({}, { 'pool.dataset.query': [projects(), { id: 'tank/projects/new' }] })).rejects.toThrow(
        'Dataset "tank/projects/new" already exists on this system',
      );
      const { ctx, query } = system();
      query
        .mockImplementationOnce(() => of([projects()]))
        .mockImplementationOnce(() => throwError(() => new Error('busy')));
      await expect(datasetCreate.plan(ctx, { name: 'tank/projects/new' })).rejects.toThrow(
        'Whether dataset "tank/projects/new" already exists could not be read (pool.dataset.query failed: busy)',
      );
    });

    it('refuses a volume as the parent, and states an unreadable parent type', async () => {
      await expect(plan({}, { 'pool.dataset.query': [projects({ type: 'VOLUME' })] })).rejects.toThrow(
        'Parent dataset "tank/projects" is a volume, and ZFS does not create a dataset under one',
      );
      expect(await describeCreate({}, { 'pool.dataset.query': [projects({ type: 7 })] })).toContain(
        'Whether "tank/projects" is a filesystem could not be read; ZFS does not create a dataset under a volume, ' +
          'so the call may be rejected.',
      );
    });

    it('states whether the new dataset will be encrypted, and under which root', async () => {
      expect(await describeCreate()).toContain(
        'It will NOT be encrypted: encryption is inherited from the parent, and "tank/projects" is not encrypted.',
      );
      const encrypted = await describeCreate(
        {},
        { 'pool.dataset.query': [projects({ encrypted: true, encryption_root: 'tank/secure' })] },
      );
      expect(encrypted).toContain(
        'It WILL BE ENCRYPTED, inheriting the encryption of "tank/projects" under encryption root "tank/secure".',
      );
      expect(encrypted).not.toContain('LOCKED');
      const locked = await describeCreate(
        {},
        { 'pool.dataset.query': [projects({ encrypted: true, encryption_root: null, locked: true })] },
      );
      expect(locked).toContain('under an encryption root that could not be read.');
      expect(locked).toContain(
        '"tank/projects" IS LOCKED. Whether a dataset can be created under a locked encryption root is ' +
          '(unconfirmed), so the call may be rejected.',
      );
      expect(
        await describeCreate({}, { 'pool.dataset.query': [projects({ encrypted: true, locked: 'no' })] }),
      ).toContain('Whether "tank/projects" is locked could not be read.');
      expect(await describeCreate({}, { 'pool.dataset.query': [projects({ encrypted: 'yes' })] })).toContain(
        'Whether "tank/projects" is encrypted could not be read, so whether the new dataset will be is not stated',
      );
    });

    describe('who can reach it', () => {
      /** The parent mounted at a path, and the answer `filesystem.getacl` gives for it. */
      const mounted = (acl: unknown, args: Record<string, unknown> = {}) =>
        describeCreate(args, {
          'pool.dataset.query': [projects({ mountpoint: '/mnt/tank/projects' })],
          'filesystem.getacl': acl,
        });
      const nfs4 = { acltype: 'NFS4', trivial: false };

      it('states GENERIC applies no ACL, sent or by default, without reading the parent ACL', async () => {
        const { ctx, call } = system({ 'pool.dataset.query': [projects({ mountpoint: '/mnt/tank/projects' })] });
        const [step] = await datasetCreate.plan(ctx, { name: 'tank/projects/new' });
        expect(step?.description).toContain('No `share_type` is sent, so the system uses its default, GENERIC.');
        expect(step?.description).toContain(
          "Who can reach it: GENERIC does not take the parent's ACL, and no ACL is applied, so the new dataset's " +
            "folder keeps ZFS's defaults",
        );
        expect(step?.description).toContain('no other account can reach it until its permissions are set');
        expect(call).not.toHaveBeenCalledWith('filesystem.getacl', expect.anything());
        expect(await mounted(nfs4, { share_type: 'GENERIC' })).toContain(
          "`share_type` GENERIC is sent. Who can reach it: GENERIC does not take the parent's ACL",
        );
      });

      it("states a parent's NFSv4 ACL is passed down, reading it at the parent's mountpoint", async () => {
        const { ctx, call } = system({
          'pool.dataset.query': [projects({ mountpoint: '/mnt/tank/projects' })],
          'filesystem.getacl': nfs4,
        });
        const [step] = await datasetCreate.plan(ctx, { name: 'tank/projects/new', share_type: 'SMB' });
        expect(call).toHaveBeenCalledWith('filesystem.getacl', ['/mnt/tank/projects']);
        expect(step?.description).toContain(
          'Who can reach it: the new dataset takes the entries "tank/projects"\'s ACL passes down, so whoever ' +
            '"tank/projects" admits through an inherited entry can reach it.',
        );
        expect(step?.description).toContain('The parent, its ACL and the name were read when this plan was made');
        expect(await mounted(nfs4, { share_type: 'APPS' })).toContain(
          'can reach it, and the built-in `apps` user, which apps installed from the TrueNAS catalog are ' +
            'understood to run as (unconfirmed), is given modify rights unless one already grants them.',
        );
      });

      it('states the restricted template for SMB and APPS, and no ACL for NFS, where nothing is passed down', async () => {
        const smb = await mounted({ acltype: 'POSIX1E', trivial: false }, { share_type: 'SMB' });
        expect(smb).toContain(
          '"tank/projects" carries no NFSv4 ACL beyond its mode to pass down, so the NFS4_RESTRICTED ACL template ' +
            "is applied: besides the folder's owner, it admits the group `builtin_users` with modify rights and the " +
            'group `builtin_administrators` with full control.',
        );
        expect(smb).not.toContain('`apps` user');
        expect(await mounted({ acltype: 'NFS4', trivial: true }, { share_type: 'APPS' })).toContain(
          'a group made for one person is not admitted. Then the built-in `apps` user',
        );
        expect(await mounted({ acltype: 'NFS4', trivial: true }, { share_type: 'NFS' })).toContain(
          'to pass down, so no ACL is applied',
        );
        expect(await describeCreate({ share_type: 'SMB' })).toContain(
          'Who can reach it: "tank/projects" is not mounted at a path, so it passes no ACL down, and the ' +
            'NFS4_RESTRICTED ACL template is applied',
        );
        expect(
          await describeCreate(
            { share_type: 'NFS' },
            { 'pool.dataset.query': [projects({ mountpoint: 'legacy' })] },
          ),
        ).toContain('is not mounted at a path, so it passes no ACL down, and no ACL is applied');
      });

      it('states both outcomes where the parent ACL could not be read', async () => {
        const failing = failingSystem(
          { 'pool.dataset.query': [projects({ mountpoint: '/mnt/tank/projects' })] },
          { 'filesystem.getacl': new Error('busy') },
        );
        const [step] = await datasetCreate.plan(failing.ctx, { name: 'tank/projects/new', share_type: 'SMB' });
        expect(step?.description).toContain(
          'WHO CAN REACH IT IS NOT KNOWN: whether "tank/projects" carries an ACL to pass down could not be read ' +
            '(busy). If it carries an NFSv4 ACL, the new dataset takes the entries',
        );
        expect(step?.description).toContain('If not, the NFS4_RESTRICTED ACL template is applied');
        expect(await mounted({ acltype: 'NFS4' }, { share_type: 'NFS' })).toContain(
          'could not be read. If it carries an NFSv4 ACL',
        );
      });
    });

    it('names every setting it sends, and says the rest are inherited', async () => {
      expect(await describeCreate()).toContain(
        "No property is set, so every property is inherited from the parent or is ZFS's default.",
      );
      const text = await describeCreate({
        comments: 'Q3 "launch"',
        compression: 'ZSTD',
        atime: 'OFF',
        recordsize: '1M',
        quota_bytes: 1073741824,
        refquota_bytes: 0,
      });
      expect(text).toContain(
        'Set on it: `comments` "Q3 \\"launch\\""; `compression` ZSTD; `atime` OFF; `recordsize` 1M; ' +
          '`quota` 1073741824 bytes (1 GiB); `refquota` no limit (sent as 0). Every other property is inherited ' +
          "from the parent or is ZFS's default.",
      );
      expect(text).toContain('The parent and the name were read when this plan was made and are not read again.');
    });

    it("checks a recordsize against the parent pool's own choices", async () => {
      const { ctx, call } = system();
      await datasetCreate.plan(ctx, { name: 'tank/projects/new', recordsize: '128K' });
      expect(call).toHaveBeenCalledWith('pool.dataset.recordsize_choices', ['tank']);
      await expect(plan({ recordsize: '3K' })).rejects.toThrow(
        '"3K" is not a record size this system accepts for dataset "tank/projects/new"; it accepts 512, 4K, 128K, 1M',
      );
      const failing = failingSystem(
        { 'pool.dataset.query': [projects()] },
        { 'pool.dataset.recordsize_choices': new Error('busy') },
      );
      await expect(datasetCreate.plan(failing.ctx, { name: 'tank/projects/new', recordsize: '1M' })).rejects.toThrow(
        'The record sizes this system accepts could not be read (pool.dataset.recordsize_choices failed: busy)',
      );
    });
  });

  describe('execute', () => {
    it('reports the created dataset through the listing fields, read off the response', async () => {
      const result = await datasetCreate.execute(system().ctx, { name: 'tank/projects/new', quota_bytes: 0 });
      expect(result).toEqual({
        name: 'tank/projects/new',
        requested: { name: 'tank/projects/new', quota_bytes: 0 },
        created: {
          id: 'tank/projects/new',
          pool: 'tank',
          type: 'FILESYSTEM',
          mountpoint: '/mnt/tank/projects/new',
          used: 98304,
          available: 1000000,
        },
        permissions: null,
        complete: true,
      });
    });

    it("reports exactly storage_list_datasets' fields", async () => {
      const listed = (await listDatasets.handler(system({ 'pool.dataset.query': [created] }).ctx, {})) as Record<
        string,
        unknown
      >[];
      const result = (await datasetCreate.execute(system().ctx, { name: 'tank/projects/new' })) as {
        created: Record<string, unknown>;
      };
      expect(Object.keys(result.created)).toEqual(Object.keys(listed[0] as Record<string, unknown>));
      expect(result.created).toEqual(listed[0]);
    });

    it('reports a field the response did not carry as null, and a response that is not a dataset as null', async () => {
      const sparse = (await datasetCreate.execute(system({ 'pool.dataset.create': { id: 'tank/projects/new' } }).ctx, {
        name: 'tank/projects/new',
      })) as { created: Record<string, unknown> };
      expect(sparse.created).toEqual({
        id: 'tank/projects/new',
        pool: null,
        type: null,
        mountpoint: null,
        used: null,
        available: null,
      });
      const empty = (await datasetCreate.execute(system({ 'pool.dataset.create': {} }).ctx, {
        name: 'tank/projects/new',
      })) as { created: Record<string, unknown> };
      expect(empty.created['id']).toBeNull();
      const none = (await datasetCreate.execute(system({ 'pool.dataset.create': true }).ctx, {
        name: 'tank/projects/new',
      })) as { created: unknown };
      expect(none.created).toBeNull();
    });

    it('lets a rejected create fail the call', async () => {
      const failing = failingSystem({}, { 'pool.dataset.create': new Error('[EEXIST] exists') });
      await expect(datasetCreate.execute(failing.ctx, { name: 'tank/projects/new' })).rejects.toThrow('[EEXIST] exists');
    });
  });

  describe('user, group and mode', () => {
    const OWNER = { user: 'postgres', group: 'postgres', mode: '750' };
    const owned = { uid: 999, gid: 998, user: 'postgres', group: 'postgres', mode: 0o40750, is_mountpoint: true };
    /** {@link system} with the setperm job: started as job 7, tracked to `tracked`. */
    const withJob = (
      over: Record<string, unknown> = {},
      tracked: Observable<unknown> = of({ id: 7, state: 'SUCCESS', time_finished: { $date: 1_756_000_000_000 } }),
      started: Observable<number> = of(7),
    ) => {
      const fake = system({ 'filesystem.stat': owned, ...over });
      const api = fake.ctx.system.client.api as unknown as Record<string, unknown>;
      const start = vi.fn(() => started);
      api['callAndGetJobId'] = start;
      api['trackJob'] = vi.fn(() => tracked);
      return { ...fake, start };
    };
    const execute = (args: Record<string, unknown>, fake = withJob()) =>
      datasetCreate.execute(fake.ctx, { name: 'tank/projects/new', ...args }) as Promise<Record<string, unknown>>;

    it('takes them as dataset_set_permissions does, and refuses a mode beside SMB or APPS', () => {
      expect(normalize({ ...OWNER, mode: '0750' })).toEqual({ name: 'tank/projects/new', ...OWNER });
      expect(() => normalize({ mode: '2770' })).toThrow('"mode" must be three octal digits');
      for (const shareType of ['SMB', 'APPS']) {
        expect(() => normalize({ mode: '770', share_type: shareType })).toThrow(
          `"mode" cannot be set with share_type ${shareType}, which gives the new dataset an ACL beyond its mode`,
        );
        expect(normalize({ user: 'postgres', share_type: shareType })).toEqual({
          name: 'tank/projects/new',
          share_type: shareType,
          user: 'postgres',
        });
      }
    });

    it('plans the setperm on the mountpoint the create answers with, then a read of it', async () => {
      const steps = await plan(OWNER);
      expect(steps.map((step) => step.method)).toEqual(['pool.dataset.create', 'filesystem.setperm', 'filesystem.stat']);
      expect(steps[0]?.params).toEqual([{ name: 'tank/projects/new', type: 'FILESYSTEM' }]);
      expect(steps[1]?.params).toEqual([
        {
          path: '<the mountpoint the create answers with>',
          ...OWNER,
          options: { recursive: false, traverse: false, stripacl: false },
        },
      ]);
      expect(steps[1]?.description).toContain('THIS IS THE SECOND CALL AND NOTHING IS ROLLED BACK');
      expect(steps.map(({ summary, kind }) => ({ summary, kind }))).toEqual([
        { summary: 'Create dataset tank/projects/new', kind: 'change' },
        { summary: 'Set user postgres, group postgres and mode 750 on it', kind: 'change' },
        { summary: 'Check who owns it', kind: 'check' },
      ]);
    });

    it('refuses a mode beside NFS where the parent passes its NFSv4 ACL down, and states it where unread', async () => {
      const parent = { 'pool.dataset.query': [projects({ mountpoint: '/mnt/tank/projects' })] };
      await expect(
        plan({ mode: '750', share_type: 'NFS' }, { ...parent, 'filesystem.getacl': { acltype: 'NFS4', trivial: false } }),
      ).rejects.toThrow('"mode" cannot be set here: "tank/projects" passes its NFSv4 ACL down');
      const unread = await plan({ mode: '750', share_type: 'NFS' }, { ...parent, 'filesystem.getacl': {} });
      expect(unread[1]?.description).toContain(
        'Whether "tank/projects" passes an NFSv4 ACL down could not be read; if it does, TrueNAS refuses the mode',
      );
      const trivial = await plan({ mode: '750', share_type: 'NFS' }, { ...parent, 'filesystem.getacl': { acltype: 'NFS4', trivial: true } });
      expect(trivial[1]?.description).not.toContain('passes an NFSv4 ACL down');
    });

    it('sets them on the mountpoint the create answered with and reads it back', async () => {
      const fake = withJob();
      const result = await execute(OWNER, fake);
      expect(fake.start).toHaveBeenCalledWith('filesystem.setperm', [
        {
          path: '/mnt/tank/projects/new',
          ...OWNER,
          options: { recursive: false, traverse: false, stripacl: false },
        },
      ]);
      expect(result).toMatchObject({
        requested: { name: 'tank/projects/new', ...OWNER },
        permissions: {
          path: '/mnt/tank/projects/new',
          setperm_error: null,
          job_id: 7,
          ended: true,
          succeeded: true,
          resulting: { user: 'postgres', group: 'postgres', mode_octal: '0750' },
          confirmed: true,
        },
        complete: true,
      });
    });

    it('reports a setperm not sent, rejected or failed as data, with the dataset made', async () => {
      const noPath = withJob({ 'pool.dataset.create': { id: 'tank/projects/new' } });
      expect(await execute(OWNER, noPath)).toMatchObject({
        created: { id: 'tank/projects/new' },
        permissions: { path: null, setperm_error: expect.stringContaining('no mountpoint'), confirmed: null },
        complete: false,
      });
      expect(noPath.start).not.toHaveBeenCalled();
      const rejected = withJob({}, undefined, throwError(() => new Error('[EINVAL] user: no such user')));
      expect(await execute(OWNER, rejected)).toMatchObject({
        permissions: {
          path: '/mnt/tank/projects/new',
          setperm_error: '[EINVAL] user: no such user',
          ended: false,
          resulting: { unavailable: 'the permissions were not set' },
        },
        complete: false,
      });
      const failed = withJob({}, of({ id: 7, state: 'FAILED', error: 'chown failed' }));
      expect(await execute(OWNER, failed)).toMatchObject({
        permissions: { setperm_error: null, ended: true, succeeded: false, error: 'chown failed' },
        complete: false,
      });
    });
  });
});
