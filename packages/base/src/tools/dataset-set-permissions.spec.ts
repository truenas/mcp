import { afterEach, describe, expect, it, vi } from 'vitest';
import { concat, NEVER, Observable, of, throwError } from 'rxjs';
import { Role } from '@/interfaces';
import { SystemHandle, ToolContext } from '@/catalog/tool';
import { datasetSetPermissions } from '@/tools/storage';

/*
 * The fake system is local, as the other job-backed specs' are: a job is a
 * stream, and the tool reads the dataset, its mountpoint twice and its ACL.
 */

type Answer = { value: unknown } | { fails: unknown };

const answer = (a: Answer): Observable<unknown> => ('fails' in a ? throwError(() => a.fails) : of(a.value));

const DATASET = 'tank/apps/postgres';
const PATH = '/mnt/tank/apps/postgres';

const row = (over: Record<string, unknown> = {}) => ({ id: DATASET, type: 'FILESYSTEM', mountpoint: PATH, ...over });

/** `filesystem.stat` for a directory: the file-type bits sit above the mode. */
const stat = (over: Record<string, unknown> = {}) => ({
  uid: 0,
  gid: 0,
  user: 'root',
  group: 'wheel',
  mode: 0o40755,
  is_mountpoint: true,
  acl: false,
  ...over,
});

const AFTER = stat({ uid: 999, gid: 998, user: 'postgres', group: 'postgres', mode: 0o40750 });

/** A trivial NFSv4 ACL: the three special entries the mode expresses. */
const TRIVIAL = {
  acltype: 'NFS4',
  trivial: true,
  acl: [
    { tag: 'owner@', id: null, type: 'ALLOW', perms: { BASIC: 'FULL_CONTROL' }, flags: { BASIC: 'NOINHERIT' } },
    { tag: 'group@', id: null, type: 'ALLOW', perms: { BASIC: 'READ' }, flags: { BASIC: 'NOINHERIT' } },
  ],
};

/** An NFSv4 ACL beyond the mode: a named group's entry with advanced perms and flags. */
const BEYOND = {
  acltype: 'NFS4',
  trivial: false,
  acl: [
    ...TRIVIAL.acl,
    {
      tag: 'GROUP',
      id: 1001,
      who: 'staff',
      type: 'ALLOW',
      perms: { READ_DATA: true, WRITE_DATA: true, EXECUTE: false },
      flags: { FILE_INHERIT: true, DIRECTORY_INHERIT: true },
    },
  ],
};

const job = (state: string, extra: Record<string, unknown> = {}) => ({
  id: 42,
  state,
  result: null,
  error: null,
  time_finished: { $date: 1_756_000_000_000 },
  ...extra,
});

function system(
  options: {
    rows?: Answer;
    stats?: Answer[];
    acl?: Answer;
    acls?: Answer[];
    started?: Observable<number>;
    tracked?: Observable<unknown>;
  } = {},
): { ctx: ToolContext; query: ReturnType<typeof vi.fn>; call: ReturnType<typeof vi.fn>; start: ReturnType<typeof vi.fn> } {
  // One answer per `filesystem.stat` and per `filesystem.getacl`, in order; the last repeats.
  const stats = options.stats ?? [{ value: stat() }, { value: AFTER }];
  const acls = options.acls ?? [options.acl ?? { value: TRIVIAL }];
  let read = 0;
  let aclRead = 0;
  const query = vi.fn(() => answer(options.rows ?? { value: [row()] }));
  const call = vi.fn((method: string) => {
    if (method === 'filesystem.stat') return answer(stats[Math.min(read++, stats.length - 1)] as Answer);
    if (method === 'filesystem.getacl') return answer(acls[Math.min(aclRead++, acls.length - 1)] as Answer);
    return throwError(() => new Error(`unexpected ${method}`));
  });
  const start = vi.fn(() => options.started ?? of(42));
  const track = vi.fn(() => options.tracked ?? of(job('SUCCESS')));
  const handle = {
    name: 'nas',
    client: { api: { query, call, callAndGetJobId: start, trackJob: track } },
  } as unknown as SystemHandle;
  return { ctx: { system: handle }, query, call, start };
}

const ARGS = { dataset: DATASET, user: 'postgres', group: 'postgres', mode: '750' };

const normalize = (args: Record<string, unknown>) => datasetSetPermissions.normalizeArgs?.({ dataset: DATASET, ...args });

describe('dataset_set_permissions', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('arguments', () => {
    it('is a reversible, single-system mutation needing the full role', () => {
      expect(datasetSetPermissions).toMatchObject({
        name: 'dataset_set_permissions',
        mutating: true,
        destructiveness: 'reversible',
        requiredRole: Role.Full,
        singleSystem: true,
      });
      const schema = datasetSetPermissions.inputSchema as { properties: Record<string, unknown>; required: string[] };
      expect(Object.keys(schema.properties)).toEqual(['dataset', 'user', 'group', 'mode', 'strip_acl']);
      expect(schema.required).toEqual(['dataset']);
    });

    it('says it is never recursive, and that nothing here puts a stripped ACL back', () => {
      expect(datasetSetPermissions.description).toContain('NEVER RECURSIVE');
      expect(datasetSetPermissions.description).toContain('NO TOOL HERE PUTS BACK AN ACL `strip_acl` REMOVED');
      expect(datasetSetPermissions.description).not.toContain(datasetSetPermissions.resultGuidance as string);
    });

    it('normalizes the mode to three digits and sends strip_acl only where it is true', () => {
      expect(normalize({ mode: '0750', systems: ['nas'] })).toEqual({ dataset: DATASET, mode: '750' });
      expect(normalize({ user: 'postgres', strip_acl: false })).toEqual({ dataset: DATASET, user: 'postgres' });
      expect(normalize({ group: 'apps', mode: '770', strip_acl: true })).toEqual({
        dataset: DATASET,
        group: 'apps',
        mode: '770',
        strip_acl: true,
      });
    });

    it('requires a dataset and at least one of user, group and mode', () => {
      expect(() => datasetSetPermissions.normalizeArgs?.({ user: 'x' })).toThrow('"dataset" is required');
      expect(() => normalize({})).toThrow('Nothing to change: pass at least one of user, group, mode');
      expect(() => normalize({ strip_acl: true })).toThrow('Nothing to change');
    });

    it.each(['2770', '75', '7500', '888', 'rwx', '', 750])('refuses the mode %j', (mode) => {
      expect(() => normalize({ mode })).toThrow('"mode" must be three octal digits, such as "750"');
    });

    it('refuses an empty name, strip_acl without a mode or not a boolean, and the arguments it does not take', () => {
      expect(() => normalize({ user: '' })).toThrow('"user" must be the name of a user account');
      expect(() => normalize({ group: 7 })).toThrow('"group" must be the name of a group');
      expect(() => normalize({ user: 'x', strip_acl: true })).toThrow('"strip_acl" is accepted only beside a "mode"');
      expect(() => normalize({ mode: '750', strip_acl: 'yes' })).toThrow('"strip_acl" must be a boolean');
      for (const key of ['recursive', 'traverse']) {
        expect(() => normalize({ mode: '750', [key]: false })).toThrow(`"${key}" is not accepted by this tool`);
      }
      for (const key of ['uid', 'gid']) {
        expect(() => normalize({ mode: '750', [key]: 0 })).toThrow(`"${key}" is not accepted by this tool`);
      }
    });

    it.each(['boot-pool/ROOT', 'freenas-boot', 'tank/.system', 'tank/ix-apps/app_mounts', 'tank/.ix-apps'])(
      'refuses the system dataset %s before anything is read',
      async (dataset) => {
        const { ctx, query } = system();
        await expect(datasetSetPermissions.plan(ctx, { dataset, mode: '750' })).rejects.toThrow(
          'a dataset TrueNAS keeps for its own use, not one of yours: its permissions are managed by TrueNAS',
        );
        expect(query).not.toHaveBeenCalled();
      },
    );
  });

  describe('plan', () => {
    it('reads the dataset, then its mountpoint, then sets the owner on it, with the flags at their safe values', async () => {
      const { ctx, query } = system();
      const steps = await datasetSetPermissions.plan(ctx, ARGS);
      expect(steps.map((step) => step.method)).toEqual(['pool.dataset.query', 'filesystem.stat', 'filesystem.setperm']);
      expect(query).toHaveBeenCalledWith('pool.dataset.query', ...(steps[0]?.params as unknown[]));
      expect(steps[1]?.params).toEqual([PATH]);
      expect(steps[2]?.params).toEqual([
        {
          path: PATH,
          user: 'postgres',
          group: 'postgres',
          mode: '750',
          options: { recursive: false, traverse: false, stripacl: false },
        },
      ]);
    });

    it('summarises two checks and the change', async () => {
      const steps = await datasetSetPermissions.plan(system().ctx, ARGS);
      expect(steps.map(({ summary, kind }) => ({ summary, kind }))).toEqual([
        { summary: `Check ${DATASET} is still there`, kind: 'check' },
        { summary: `Check who owns ${DATASET} now`, kind: 'check' },
        { summary: `Set user postgres, group postgres and mode 750 on ${DATASET}`, kind: 'change' },
      ]);
      expect(steps[2]).not.toHaveProperty('caution');
    });

    it('names the current owner, group and mode, and says only the directory changes', async () => {
      const steps = await datasetSetPermissions.plan(system().ctx, { dataset: DATASET, mode: '0700' });
      const owned = 'owned by user "root" (uid 0) and group "wheel" (gid 0), with mode 0755';
      expect(steps[1]?.description).toContain(`It is now ${owned}.`);
      expect(steps[2]?.description).toContain(`Set mode 700 on "${PATH}", the mountpoint of dataset "${DATASET}". It is now ${owned}.`);
      expect(steps[2]?.description).toContain('ONLY THE MOUNTPOINT DIRECTORY ITSELF CHANGES');
      expect(steps[2]?.description).toContain('for at most 30 seconds');
      const unnamed = await datasetSetPermissions.plan(
        system({ stats: [{ value: stat({ user: null, gid: 'x' }) }] }).ctx,
        { dataset: DATASET, user: 'bob' },
      );
      expect(unnamed[1]?.description).toContain(
        'owned by user with no name reported (uid 0) and a group that could not be read, with mode 0755',
      );
    });

    it('fails naming a dataset the response does not list, or one that could not be read', async () => {
      await expect(
        datasetSetPermissions.plan(system({ rows: { value: [row({ id: 'tank/apps' })] } }).ctx, ARGS),
      ).rejects.toThrow(`Dataset "${DATASET}" does not exist on this system`);
      await expect(
        datasetSetPermissions.plan(system({ rows: { fails: new Error('busy') } }).ctx, ARGS),
      ).rejects.toThrow(`Dataset "${DATASET}" could not be read (pool.dataset.query failed: busy), so nothing is changed`);
    });

    it('fails on a volume, and on a dataset not mounted at a path', async () => {
      await expect(
        datasetSetPermissions.plan(system({ rows: { value: [row({ type: 'VOLUME' })] } }).ctx, ARGS),
      ).rejects.toThrow('is a volume, which has no mountpoint to own');
      for (const mountpoint of [null, 'legacy', 'none']) {
        await expect(
          datasetSetPermissions.plan(system({ rows: { value: [row({ mountpoint })] } }).ctx, ARGS),
        ).rejects.toThrow('is not mounted at a path, so there is no directory to change');
      }
    });

    it('fails where the path is not the dataset mount, or that could not be read', async () => {
      await expect(
        datasetSetPermissions.plan(system({ stats: [{ value: stat({ is_mountpoint: false }) }] }).ctx, ARGS),
      ).rejects.toThrow(`"${PATH}" is not the mount point of dataset "${DATASET}"`);
      await expect(
        datasetSetPermissions.plan(system({ stats: [{ value: stat({ is_mountpoint: undefined }) }] }).ctx, ARGS),
      ).rejects.toThrow(`"${PATH}" could not be read as the mount point`);
      await expect(
        datasetSetPermissions.plan(system({ stats: [{ fails: new Error('ENOENT') }] }).ctx, ARGS),
      ).rejects.toThrow(`"${PATH}" could not be read (ENOENT), so nothing is changed`);
    });

    describe('the ACL', () => {
      const beyond = { value: BEYOND };
      const STRIP = { ...ARGS, strip_acl: true };

      it('fails a mode on a path with an ACL beyond its mode, naming strip_acl', async () => {
        await expect(datasetSetPermissions.plan(system({ acl: beyond }).ctx, ARGS)).rejects.toThrow(
          `"${PATH}" carries an NFS4 ACL beyond its mode, and TrueNAS refuses a mode there unless "strip_acl" is set`,
        );
      });

      it('leaves the ACL alone for an owner change without a mode', async () => {
        const steps = await datasetSetPermissions.plan(system({ acl: beyond }).ctx, { dataset: DATASET, user: 'postgres' });
        expect(steps[2]?.description).toContain('The ACL is left as it is.');
        expect(steps[2]).not.toHaveProperty('caution');
      });

      it('plans a read of the ACL before the call, and lists every entry strip_acl removes', async () => {
        const steps = await datasetSetPermissions.plan(system({ acl: beyond }).ctx, STRIP);
        expect(steps.map((step) => step.method)).toEqual([
          'pool.dataset.query',
          'filesystem.stat',
          'filesystem.getacl',
          'filesystem.setperm',
        ]);
        expect(steps[2]).toMatchObject({ params: [PATH], summary: 'Record the ACL strip_acl removes', kind: 'check' });
        expect(steps[3]?.params).toMatchObject([{ options: { stripacl: true } }]);
        expect(steps[3]?.description).toContain(
          '`stripacl` is sent as true, removing 3 entries of its NFS4 ACL: ALLOW owner@: FULL_CONTROL, flags ' +
            'NOINHERIT; ALLOW group@: READ, flags NOINHERIT; ALLOW group "staff" (gid 1001): READ_DATA,WRITE_DATA, ' +
            'flags DIRECTORY_INHERIT,FILE_INHERIT. They are read again immediately before the call and listed in ' +
            'the result, so a person can put them back in the TrueNAS web UI.',
        );
        expect(steps[3]?.description).not.toContain('is not read again');
        expect(steps[3]?.caution).toBe(
          `strip_acl REMOVES EVERY ENTRY OF THE NFS4 ACL on "${PATH}", leaving only the mode: an account or group ` +
            'it admits beyond the owner and group loses that access. No tool here puts the ACL back; the result ' +
            'lists each entry removed.',
        );
      });

      it('lists POSIX entries with their default flag, and says strip_acl removes nothing where the ACL is trivial', async () => {
        const posix = {
          acltype: 'POSIX1E',
          trivial: false,
          acl: [{ tag: 'USER', id: 1000, who: 'bob', default: true, perms: { READ: true, WRITE: false, EXECUTE: true } }],
        };
        const steps = await datasetSetPermissions.plan(system({ acl: { value: posix } }).ctx, STRIP);
        expect(steps[3]?.description).toContain('removing 1 entry of its POSIX1E ACL: default user "bob" (uid 1000): EXECUTE,READ.');
        const trivial = await datasetSetPermissions.plan(system().ctx, STRIP);
        expect(trivial[3]?.description).toContain(
          'It carries no ACL beyond its mode, so `strip_acl` removes nothing the mode does not already say; the ' +
            'entries it has are still listed in the result.',
        );
        expect(trivial[3]).not.toHaveProperty('caution');
      });

      it('fails a strip_acl plan where the ACL cannot be read whole, so nothing is stripped unrecorded', async () => {
        for (const acl of [
          { fails: new Error('EPERM') },
          { value: { acltype: 'NFS4', trivial: false } },
          { value: { ...BEYOND, acl: [...BEYOND.acl, 'junk'] } },
          { value: { acltype: 'NEW_KIND', trivial: false, acl: [{ tag: 'x' }] } },
        ]) {
          await expect(datasetSetPermissions.plan(system({ acl }).ctx, STRIP)).rejects.toThrow(
            'so what strip_acl removes cannot be recorded',
          );
        }
      });

      it('states an ACL that could not be read beside a mode without strip_acl', async () => {
        const plain = await datasetSetPermissions.plan(system({ acl: { fails: new Error('EPERM') } }).ctx, ARGS);
        expect(plain[2]?.description).toContain(
          'Whether it carries an ACL beyond its mode could not be read (EPERM); TrueNAS refuses a mode on one ' +
            'unless `strip_acl` is set, so the call may be rejected.',
        );
      });

      it('states an ACL whose kind beyond the mode could not be read, with a caution', async () => {
        const steps = await datasetSetPermissions.plan(
          system({ acl: { value: { ...BEYOND, trivial: 'no' } } }).ctx,
          STRIP,
        );
        expect(steps[3]?.description).toContain('which may or may not say more than the mode, since that could not be read');
        expect(steps[3]?.caution).toContain('strip_acl REMOVES EVERY ENTRY OF ANY ACL');
      });
    });
  });

  describe('execute', () => {
    it('starts the job with the planned params, and reports both readings and the agreement', async () => {
      const planned = await datasetSetPermissions.plan(system().ctx, ARGS);
      const { ctx, start } = system();
      const result = await datasetSetPermissions.execute(ctx, ARGS);
      expect(start).toHaveBeenCalledWith('filesystem.setperm', planned[2]?.params);
      expect(result).toEqual({
        dataset: DATASET,
        requested: { dataset: DATASET, user: 'postgres', group: 'postgres', mode: '750' },
        path: PATH,
        previously: {
          unavailable: null,
          uid: 0,
          gid: 0,
          user: 'root',
          group: 'wheel',
          mode_octal: '0755',
          is_mountpoint: true,
        },
        removed_acl: null,
        watched_seconds: 30,
        job_id: 42,
        ended: true,
        succeeded: true,
        job_state: 'SUCCESS',
        error: null,
        finished_at: new Date(1_756_000_000_000).toISOString(),
        watch_error: null,
        resulting: {
          unavailable: null,
          uid: 999,
          gid: 998,
          user: 'postgres',
          group: 'postgres',
          mode_octal: '0750',
          is_mountpoint: true,
        },
        confirmed: true,
        changed: true,
      });
    });

    it('reports every entry of the ACL read immediately before a strip_acl call, and null without one', async () => {
      const { ctx, call, start } = system({ acls: [{ value: BEYOND }] });
      const result = (await datasetSetPermissions.execute(ctx, { ...ARGS, strip_acl: true })) as Record<string, unknown>;
      expect(call).toHaveBeenCalledWith('filesystem.getacl', [PATH]);
      expect(start).toHaveBeenCalledWith('filesystem.setperm', [expect.objectContaining({ options: expect.objectContaining({ stripacl: true }) })]);
      expect(result['removed_acl']).toEqual({
        acl_type: 'NFS4',
        entries: [
          { tag: 'owner@', id: null, who: null, type: 'ALLOW', default: null, perms: 'FULL_CONTROL', flags: 'NOINHERIT' },
          { tag: 'group@', id: null, who: null, type: 'ALLOW', default: null, perms: 'READ', flags: 'NOINHERIT' },
          {
            tag: 'GROUP',
            id: 1001,
            who: 'staff',
            type: 'ALLOW',
            default: null,
            perms: 'READ_DATA,WRITE_DATA',
            flags: 'DIRECTORY_INHERIT,FILE_INHERIT',
          },
        ],
      });
      const plain = system();
      expect(await datasetSetPermissions.execute(plain.ctx, ARGS)).toMatchObject({ removed_acl: null });
      expect(plain.call).not.toHaveBeenCalledWith('filesystem.getacl', expect.anything());
    });

    it('records perms or flags that set nothing as an empty text, apart from ones that could not be read', async () => {
      const acl = {
        acltype: 'NFS4',
        trivial: false,
        acl: [
          { tag: 'USER', id: 1000, who: 'bob', type: 'DENY', perms: { READ_DATA: false }, flags: { FILE_INHERIT: false } },
          { tag: 'everyone@', type: 'ALLOW', perms: 'READ', flags: null },
        ],
      };
      const steps = await datasetSetPermissions.plan(system({ acl: { value: acl } }).ctx, { ...ARGS, strip_acl: true });
      expect(steps[3]?.description).toContain(
        'DENY user "bob" (uid 1000): no permissions; ALLOW everyone@: permissions that could not be read, flags ' +
          'that could not be read.',
      );
      const result = (await datasetSetPermissions.execute(system({ acl: { value: acl } }).ctx, {
        ...ARGS,
        strip_acl: true,
      })) as { removed_acl: { entries: Record<string, unknown>[] } };
      expect(result.removed_acl.entries.map(({ perms, flags }) => ({ perms, flags }))).toEqual([
        { perms: '', flags: '' },
        { perms: null, flags: null },
      ]);
    });

    it('refuses a strip_acl call whose ACL cannot be read whole again, sending nothing', async () => {
      const { ctx, start } = system({ acls: [{ value: BEYOND }, { fails: new Error('socket closed') }] });
      await datasetSetPermissions.plan(ctx, { ...ARGS, strip_acl: true });
      await expect(datasetSetPermissions.execute(ctx, { ...ARGS, strip_acl: true })).rejects.toThrow(
        `The ACL of "${PATH}" could not be read (socket closed), so what strip_acl removes cannot be recorded`,
      );
      expect(start).not.toHaveBeenCalled();
    });

    it('refuses where the dataset is no longer mounted there, sending nothing', async () => {
      const { ctx, start } = system({ stats: [{ value: stat({ is_mountpoint: false }) }] });
      await expect(datasetSetPermissions.execute(ctx, ARGS)).rejects.toThrow('is not the mount point');
      expect(start).not.toHaveBeenCalled();
      const gone = system({ rows: { value: [] } });
      await expect(datasetSetPermissions.execute(gone.ctx, ARGS)).rejects.toThrow('does not exist');
      expect(gone.start).not.toHaveBeenCalled();
    });

    it('reports confirmed false where a field reads back as something else, and nothing changed as false', async () => {
      const result = await datasetSetPermissions.execute(
        system({ stats: [{ value: stat() }, { value: stat({ user: 'postgres' }) }] }).ctx,
        { dataset: DATASET, user: 'postgres', mode: '750' },
      );
      expect(result).toMatchObject({ confirmed: false, changed: false });
    });

    it('reports a read back that failed as a section, without failing the change', async () => {
      const result = await datasetSetPermissions.execute(
        system({ stats: [{ value: stat() }, { fails: new Error('socket closed') }] }).ctx,
        ARGS,
      );
      expect(result).toMatchObject({
        ended: true,
        resulting: { unavailable: 'socket closed', uid: null, mode_octal: null },
        confirmed: null,
        changed: null,
      });
    });

    it('reports a job that failed, and one still running when the watch ends', async () => {
      const failed = await datasetSetPermissions.execute(
        system({ tracked: of(job('FAILED', { error: '[EINVAL] user: no such user' })) }).ctx,
        ARGS,
      );
      expect(failed).toMatchObject({ ended: true, succeeded: false, error: '[EINVAL] user: no such user' });
      vi.useFakeTimers();
      const pending = datasetSetPermissions.execute(system({ tracked: concat(of(job('RUNNING')), NEVER) }).ctx, ARGS);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await pending).toMatchObject({ ended: false, succeeded: null, job_id: 42, finished_at: null });
    });

    it('fails where the call fails before any job was named', async () => {
      const started = throwError(() => new Error('[EINVAL] filesystem.setperm.mode: Non-trivial ACL present'));
      await expect(datasetSetPermissions.execute(system({ started }).ctx, ARGS)).rejects.toThrow('Non-trivial ACL');
    });
  });
});
