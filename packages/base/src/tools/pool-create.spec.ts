import { describe, expect, it, vi } from 'vitest';
import { concat, EMPTY, NEVER, Observable, of, throwError } from 'rxjs';
import { Role } from '@/interfaces';
import { PlanStep, SystemHandle, ToolContext } from '@/catalog/tool';
import { poolCreate } from '@/tools/index';
import { ToolCatalog } from '@/catalog/catalog';
import { ConfirmationService } from '@/execution/confirmation';
import { ToolExecutor } from '@/execution/executor';
import { SystemRegistry } from '@/registry/system-registry';

describe('pool_create', () => {
  const GiB = 1024 ** 3;

  /** A disk as `disk.query` with `extra.pools` answers with one. */
  const disk = (name: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
    name,
    serial: `SN-${name}`,
    model: 'WDC WD10EFRX',
    size: 1000 * GiB,
    pool: null,
    ...over,
  });

  /** A disk as the caller names it: its name and the serial `disks_list` reports for it. */
  const named = (name: string) => ({ name, serial: `SN-${name}` });

  /** Arguments whose vdevs name disks by bare name, turned into the `{ name, serial }` the tool takes. */
  const withDisks = (args: Record<string, unknown>): Record<string, unknown> => {
    const vdevs = args['vdevs'];
    if (!Array.isArray(vdevs)) return args;
    return {
      ...args,
      vdevs: vdevs.map((vdev: unknown) =>
        Array.isArray(vdev) ? vdev.map((entry: unknown) => (typeof entry === 'string' ? named(entry) : entry)) : vdev,
      ),
    };
  };

  /** A topology node's error counters where its row carried no `stats`, as `createdRow`'s do not. */
  const noCounts = { read_errors: null, write_errors: null, checksum_errors: null };

  /** A disk as `disk.details` lists it among the unused. */
  const unusedRow = (name: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
    name,
    exported_zpool: null,
    ...over,
  });

  /** A pool row as `pool.query` answers with one once the pool exists. */
  const createdRow = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: 3,
    name: 'tank',
    status: 'ONLINE',
    healthy: true,
    size: 990 * GiB,
    allocated: 1 * GiB,
    free: 989 * GiB,
    topology: {
      data: [
        {
          name: 'mirror-0',
          type: 'MIRROR',
          status: 'ONLINE',
          disk: null,
          children: [
            { name: 'sdb1', type: 'DISK', status: 'ONLINE', disk: 'sdb', children: [] },
            { name: 'sdc1', type: 'DISK', status: 'ONLINE', disk: 'sdc', children: [] },
          ],
        },
      ],
    },
    ...over,
  });

  /** A job as the client's tracking emits one. */
  const jobAt = (state: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: 91,
    method: 'pool.create',
    state,
    result: null,
    error: null,
    time_finished: { $date: 1_756_000_000_000 },
    ...extra,
  });

  /** An answer: the value, or the failure that stopped the read. */
  type Answer = { value: unknown } | { fails: unknown };
  const answer = (read: Answer) => ('fails' in read ? throwError(() => read.fails) : of(read.value));

  interface Fixture {
    disks?: Answer[];
    boot?: Answer;
    unused?: Answer;
    validate?: Answer;
    pools?: Answer[];
    started?: Observable<number>;
    job?: Observable<unknown>;
  }

  /**
   * A system answering each read from its own queue — the last answer repeats —
   * and following a started job. `pools` is every `pool.query`: the plan's
   * name check, then the read after the watch.
   */
  function poolSystem(fixture: Fixture = {}) {
    const queue = (answers: Answer[]) => {
      let index = 0;
      return () => answer(answers[Math.min(index++, answers.length - 1)]);
    };
    const diskReads = queue(fixture.disks ?? [{ value: [disk('sdb'), disk('sdc'), disk('sdd'), disk('sde')] }]);
    const poolReads = queue(fixture.pools ?? [{ value: [] }, { value: [createdRow()] }]);
    const query = vi.fn((method: string) => (method === 'disk.query' ? diskReads() : poolReads()));
    const call = vi.fn((method: string) => {
      if (method === 'pool.validate_name') return answer(fixture.validate ?? { value: true });
      if (method === 'boot.get_disks') return answer(fixture.boot ?? { value: ['sda'] });
      return answer(fixture.unused ?? { value: ['sdb', 'sdc', 'sdd', 'sde'].map((name) => unusedRow(name)) });
    });
    const start = vi.fn(() => fixture.started ?? of(91));
    const track = vi.fn(() => fixture.job ?? of(jobAt('SUCCESS')));
    const system = {
      name: 'nas',
      client: { api: { query, call, callAndGetJobId: start, trackJob: track } },
    } as unknown as SystemHandle;
    const ctx: ToolContext = { system };
    return { ctx, query, call, start, track };
  }

  const mirrorArgs = withDisks({ name: 'tank', layout: 'MIRROR', vdevs: [['sdb', 'sdc']] });

  const planSteps = async (ctx: ToolContext, args: Record<string, unknown> = mirrorArgs): Promise<PlanStep[]> => {
    const steps = await poolCreate.plan(ctx, withDisks(args));
    expect(steps).toHaveLength(5);
    return steps;
  };

  /** The creation step's description. */
  const planText = async (args: Record<string, unknown> = mirrorArgs, fixture: Fixture = {}): Promise<string> =>
    (await planSteps(poolSystem(fixture).ctx, args))[3].description;

  it('is the one irreversible mutating tool, needing the full role, on one system per call', () => {
    expect(poolCreate).toMatchObject({
      name: 'pool_create',
      mutating: true,
      destructiveness: 'irreversible',
      requiredRole: Role.Full,
      singleSystem: true,
    });
  });

  describe('through the executor', () => {
    function twoSystems() {
      const registry = new SystemRegistry();
      for (const name of ['nas1', 'nas2']) {
        registry.add({ ...poolSystem().ctx.system, name });
      }
      const catalog = new ToolCatalog();
      catalog.register(poolCreate);
      return new ToolExecutor({ catalog, registry, confirmations: new ConfirmationService() });
    }

    it.each([['all'], [['all']], [['nas1', 'nas2']], [['nas1', 'all']]])(
      'refuses systems %j before planning anything',
      async (systems) => {
        await expect(twoSystems().execute('pool_create', { ...mirrorArgs, systems })).rejects.toThrow(
          'Tool "pool_create" runs on one system per call',
        );
      },
    );

    it('plans on the one system named', async () => {
      const outcome = await twoSystems().execute('pool_create', { ...mirrorArgs, systems: 'nas1' });
      expect(outcome.type === 'PLAN' && outcome.plan.systems).toEqual(['nas1']);
    });
  });

  it('takes a name, a layout and the vdevs, and offers every declared layout but dRAID', () => {
    const schema = poolCreate.inputSchema as {
      properties: Record<string, { enum?: string[] }>;
      required: string[];
    };
    expect(Object.keys(schema.properties)).toEqual(['name', 'layout', 'vdevs']);
    expect(schema.required).toEqual(['name', 'layout', 'vdevs']);
    expect(schema.properties['layout'].enum).toEqual(['MIRROR', 'RAIDZ1', 'RAIDZ2', 'RAIDZ3', 'STRIPE']);
  });

  describe('description', () => {
    it('leads with the erasure and says nothing undoes it', () => {
      expect(poolCreate.description).toContain('IT ERASES EVERYTHING ON EVERY DISK IT IS GIVEN, and nothing undoes that');
    });

    it('says the disks are checked twice, and how a read failure lands', () => {
      expect(poolCreate.description).toContain('EVERY DISK IS CHECKED AT PLAN TIME AND AGAIN IMMEDIATELY BEFORE THE CALL');
      expect(poolCreate.description).toContain('a read that fails refuses every disk');
    });

    it('does not partition a false ended', () => {
      expect(poolCreate.resultGuidance).toContain('FALSE MEANS NOTHING WAS ESTABLISHED AND IS NOT ONE ANSWER');
    });

    it('does not advertise the result guidance it carries', () => {
      expect(poolCreate.description).not.toContain(poolCreate.resultGuidance ?? '');
    });
  });

  describe('normalizeArgs', () => {
    it('drops the executor arguments and keeps the three it takes', () => {
      expect(poolCreate.normalizeArgs?.({ ...mirrorArgs, systems: 'all' })).toEqual(mirrorArgs);
    });

    it('keeps only the name and serial of each disk, so the token binds both', () => {
      const vdevs = [[{ ...named('sdb'), size: 1 }, named('sdc')]];
      expect(poolCreate.normalizeArgs?.({ ...mirrorArgs, vdevs })).toEqual(mirrorArgs);
    });

    it.each([{}, { name: '' }, { name: 7 }])('refuses a name it cannot read: %o', (over) => {
      expect(() => poolCreate.normalizeArgs?.({ ...mirrorArgs, name: undefined, ...over })).toThrow(
        '"name" is required',
      );
    });

    it.each(['mirror', 'DRAID1', 'RAIDZ', undefined])('refuses a layout it does not offer: %s', (layout) => {
      expect(() => poolCreate.normalizeArgs?.({ ...mirrorArgs, layout })).toThrow(
        '"layout" is required and must be one of MIRROR, RAIDZ1, RAIDZ2, RAIDZ3, STRIPE',
      );
    });

    it.each([undefined, [], 'sdb'])('refuses vdevs that are not a non-empty list: %o', (vdevs) => {
      expect(() => poolCreate.normalizeArgs?.({ ...mirrorArgs, vdevs })).toThrow('"vdevs" is required');
    });

    it('refuses a vdev that is not a list of disks', () => {
      expect(() => poolCreate.normalizeArgs?.({ ...mirrorArgs, vdevs: ['sdb'] })).toThrow(
        '"vdevs" entry 1 must be a list of disks',
      );
    });

    it.each([
      ['a bare name', 'sdb'],
      ['no serial', { name: 'sdb' }],
      ['an empty serial', { name: 'sdb', serial: '' }],
      ['an empty name', { name: '', serial: 'SN-sdb' }],
      ['a serial that is not text', { name: 'sdb', serial: 7 }],
    ])('refuses a disk given as %s, since the serial is what the approval binds', (_case, entry) => {
      expect(() => poolCreate.normalizeArgs?.({ ...mirrorArgs, vdevs: [[entry, named('sdc')]] })).toThrow(
        '"vdevs" entry 1 must hold disks as {"name", "serial"}',
      );
    });

    it.each([
      ['MIRROR', 2],
      ['RAIDZ1', 3],
      ['RAIDZ2', 4],
      ['RAIDZ3', 5],
    ])('refuses a %s vdev narrower than %i disks', (layout, minimum) => {
      const vdev = ['sdb', 'sdc', 'sdd', 'sde', 'sdf'].slice(0, (minimum as number) - 1);
      expect(() => poolCreate.normalizeArgs?.(withDisks({ ...mirrorArgs, layout, vdevs: [vdev] }))).toThrow(
        `needs at least ${minimum}`,
      );
    });

    it('accepts a stripe of one disk', () => {
      expect(
        poolCreate.normalizeArgs?.(withDisks({ ...mirrorArgs, layout: 'STRIPE', vdevs: [['sdb']] })),
      ).toMatchObject({ layout: 'STRIPE' });
    });

    it('refuses a disk named twice, across vdevs too', () => {
      expect(() =>
        poolCreate.normalizeArgs?.(withDisks({ ...mirrorArgs, vdevs: [['sdb', 'sdc'], ['sdc', 'sdd']] })),
      ).toThrow('Disk "sdc" is named more than once');
    });
  });

  describe('plan', () => {
    it('names every call execute makes, in order, with the params it makes them with', async () => {
      const steps = await planSteps(poolSystem().ctx);
      expect(steps.map((step) => step.method)).toEqual([
        'disk.query',
        'boot.get_disks',
        'disk.details',
        'pool.create',
        'pool.query',
      ]);
      expect(steps[0].params).toEqual([[], { extra: { pools: true } }]);
      expect(steps[2].params).toEqual([{ type: 'UNUSED' }]);
      expect(steps[3].params).toEqual([
        { name: 'tank', encryption: false, topology: { data: [{ type: 'MIRROR', disks: ['sdb', 'sdc'] }] } },
      ]);
      expect(steps[4].params).toEqual([[['name', '=', 'tank']], {}]);
    });

    it('says the reads are made again before the call and refuse it', async () => {
      const [diskRead] = await planSteps(poolSystem().ctx);
      expect(diskRead.description).toContain('immediately before the call');
      expect(diskRead.description).toContain('refuses the call and nothing is sent');
    });

    it('names every disk it will erase, plainly', async () => {
      const text = await planText({ ...mirrorArgs, vdevs: [['sdb', 'sdc'], ['sdd', 'sde']] });
      expect(text).toContain('THIS ERASES EVERYTHING ON 4 DISKS: "sdb" (serial "SN-sdb", ');
      expect(text).toContain('"sde" (serial "SN-sde", ');
      expect(text).toContain('Layout: 2 MIRROR vdevs (vdev 1: sdb, sdc; vdev 2: sdd, sde)');
    });

    it('identifies every disk by serial, model and size, as the approver checks it against the hardware', async () => {
      const text = await planText(mirrorArgs, {
        disks: [{ value: [disk('sdb'), disk('sdc', { model: null, size: null })] }],
      });
      expect(text).toContain(
        '"sdb" (serial "SN-sdb", model WDC WD10EFRX, size 1073741824000 bytes (1000 GiB)), ' +
          '"sdc" (serial "SN-sdc", model (not reported), size (not reported))',
      );
      expect(text).toContain('a disk whose serial no longer matches is refused and nothing is sent');
    });

    it('estimates the usable capacity per layout, and says ZFS overhead is not subtracted', async () => {
      const twoMirrors = await planText({ ...mirrorArgs, vdevs: [['sdb', 'sdc'], ['sdd', 'sde']] });
      expect(twoMirrors).toContain(`USABLE CAPACITY, ESTIMATED: ${2000 * GiB} bytes`);
      expect(twoMirrors).toContain('the pool will report less');
      const raidz1 = await planText({ ...mirrorArgs, layout: 'RAIDZ1', vdevs: [['sdb', 'sdc', 'sdd', 'sde']] });
      expect(raidz1).toContain(`USABLE CAPACITY, ESTIMATED: ${3000 * GiB} bytes`);
      const stripe = await planText({ ...mirrorArgs, layout: 'STRIPE', vdevs: [['sdb', 'sdc']] });
      expect(stripe).toContain(`USABLE CAPACITY, ESTIMATED: ${2000 * GiB} bytes`);
    });

    it('counts each disk of a vdev as its smallest', async () => {
      const text = await planText(mirrorArgs, {
        disks: [{ value: [disk('sdb', { size: 500 * GiB }), disk('sdc')] }],
      });
      expect(text).toContain(`USABLE CAPACITY, ESTIMATED: ${500 * GiB} bytes`);
    });

    it('says the capacity could not be estimated where a disk reported no size', async () => {
      const text = await planText(mirrorArgs, { disks: [{ value: [disk('sdb', { size: null }), disk('sdc')] }] });
      expect(text).toContain('USABLE CAPACITY COULD NOT BE ESTIMATED: "sdb" reported no size');
    });

    describe('as an approval card shows it', () => {
      it('marks the reads as checks and the creation as the change', async () => {
        const steps = await planSteps(poolSystem().ctx);
        expect(steps.map((step) => step.kind)).toEqual(['check', 'check', 'check', 'change', 'check']);
        expect(steps.map((step) => step.summary)).toEqual([
          'Check each disk still has its serial and belongs to no pool, right before it runs',
          'Check none of the disks is a boot disk, right before it runs',
          'Check the disks are still unused, right before it runs',
          'Create pool tank: MIRROR across 2 disks, about 1000 GiB usable',
          'Check pool tank once it is created',
        ]);
        expect(steps.filter((step) => step.caution !== undefined)).toHaveLength(1);
      });

      it('names every disk erased in the caution', async () => {
        const [, , , create] = await planSteps(poolSystem().ctx, {
          ...mirrorArgs,
          vdevs: [['sdb', 'sdc'], ['sdd', 'sde']],
        });
        expect(create.summary).toBe('Create pool tank: 2 MIRROR vdevs across 4 disks, about 2 TiB usable');
        expect(create.caution).toBe(
          'Erases everything on sdb (serial SN-sdb), sdc (serial SN-sdc), sdd (serial SN-sdd) and sde (serial SN-sde)',
        );
      });

      it('states the size in human units, to a place below 10', async () => {
        const [, , , create] = await planSteps(poolSystem().ctx, {
          ...mirrorArgs,
          layout: 'RAIDZ2',
          vdevs: [['sdb', 'sdc', 'sdd', 'sde']],
        });
        expect(create.summary).toBe('Create pool tank: RAIDZ2 across 4 disks, about 2 TiB usable');
        const [, , , raidz1] = await planSteps(poolSystem().ctx, {
          ...mirrorArgs,
          layout: 'RAIDZ1',
          vdevs: [['sdb', 'sdc', 'sdd', 'sde']],
        });
        expect(raidz1.summary).toBe('Create pool tank: RAIDZ1 across 4 disks, about 2.9 TiB usable');
        const tiny = poolSystem({ disks: [{ value: [disk('sdb', { size: 512 })] }] });
        const [, , , stripe] = await planSteps(tiny.ctx, { ...mirrorArgs, layout: 'STRIPE', vdevs: [['sdb']] });
        expect(stripe.summary).toBe('Create pool tank: STRIPE across 1 disk, about 512 bytes usable');
      });

      it('leaves the size out where a disk reported none', async () => {
        const unsized = poolSystem({ disks: [{ value: [disk('sdb', { size: null }), disk('sdc')] }] });
        const [, , , create] = await planSteps(unsized.ctx);
        expect(create.summary).toBe('Create pool tank: MIRROR across 2 disks');
      });

      it('says losing any disk loses the pool where nothing is redundant', async () => {
        const [, , , create] = await planSteps(poolSystem().ctx, { ...mirrorArgs, layout: 'STRIPE' });
        expect(create.caution).toBe(
          'Erases everything on sdb (serial SN-sdb) and sdc (serial SN-sdc), and losing any one of them loses the whole pool',
        );
      });

      it('keeps the summary and caution free of bytes, method names and capitals', async () => {
        const [, , , create] = await planSteps(poolSystem().ctx);
        for (const text of [create.summary, create.caution]) {
          expect(text).not.toMatch(/bytes|pool\.create|core\.get_jobs|ERASE/);
        }
      });
    });

    it('states how many disks can fail, and what one more costs', async () => {
      expect(await planText()).toContain('DISKS THAT CAN FAIL WITHOUT LOSING DATA: any 1. One more loses the WHOLE POOL.');
      expect(
        await planText({ ...mirrorArgs, layout: 'RAIDZ2', vdevs: [['sdb', 'sdc', 'sdd', 'sde']] }),
      ).toContain('any 2. One more loses the WHOLE POOL.');
      expect(await planText({ ...mirrorArgs, vdevs: [['sdb', 'sdc'], ['sdd', 'sde']] })).toContain(
        'any 1. More are survived only where they fail in different vdevs, up to 1 in each vdev',
      );
      expect(await planText({ ...mirrorArgs, vdevs: [['sdb', 'sdc', 'sdd'], ['sde', 'sdf']] }, {
        disks: [{ value: ['sdb', 'sdc', 'sdd', 'sde', 'sdf'].map((name) => disk(name)) }],
        unused: { value: ['sdb', 'sdc', 'sdd', 'sde', 'sdf'].map((name) => unusedRow(name)) },
      })).toContain('up to 2 in vdev 1, 1 in vdev 2');
    });

    it('says outright that a stripe survives no failure', async () => {
      expect(await planText({ ...mirrorArgs, layout: 'STRIPE', vdevs: [['sdb']] })).toContain(
        'NO DISK CAN FAIL WITHOUT LOSING DATA',
      );
    });

    it('names the watch and says the creation continues past it', async () => {
      expect(await planText()).toContain('at most 30 seconds. The creation continues if it takes longer.');
    });

    it.each([
      [
        'a disk whose name now carries another serial',
        { disks: [{ value: [disk('sdb', { serial: 'SN-other' }), disk('sdc')] }] },
        '"sdb" has serial "SN-other", not "SN-sdb": that name now refers to a different disk',
      ],
      [
        'a disk that reports no serial',
        { disks: [{ value: [disk('sdb', { serial: null }), disk('sdc')] }] },
        '"sdb" reports no serial, so it cannot be checked to be the disk with serial "SN-sdb"',
      ],
      ['a disk in a pool', { disks: [{ value: [disk('sdb', { pool: 'data' }), disk('sdc')] }] }, '"sdb" belongs to pool "data"'],
      ['a boot-pool disk', { boot: { value: ['sdb'] } }, '"sdb" is a disk of the boot pool'],
      [
        'a disk whose membership was not reported',
        { disks: [{ value: [{ name: 'sdb', serial: 'SN-sdb', size: GiB }, disk('sdc')] }] },
        '"sdb" has no pool membership reported',
      ],
      [
        'a membership it cannot read',
        { disks: [{ value: [disk('sdb', { pool: 7 }), disk('sdc')] }] },
        '"sdb" reports a pool membership this tool could not read',
      ],
      ['a disk the system does not list', { disks: [{ value: [disk('sdc')] }] }, '"sdb" is not a disk this system lists'],
      [
        'a disk not listed as unused',
        { unused: { value: [unusedRow('sdc')] } },
        '"sdb" is not listed as unused by `disk.details`',
      ],
      [
        'a disk listed as unused that carries an exported pool',
        { unused: { value: [unusedRow('sdb', { exported_zpool: 'old' }), unusedRow('sdc')] } },
        '"sdb" carries exported pool "old", which erasing it destroys',
      ],
      [
        'a disk whose exported pool was not reported',
        { unused: { value: [{ name: 'sdb' }, unusedRow('sdc')] } },
        '"sdb" has no `exported_zpool` reported by `disk.details`',
      ],
      [
        'an exported pool it cannot read',
        { unused: { value: [unusedRow('sdb', { exported_zpool: 7 }), unusedRow('sdc')] } },
        '"sdb" reports an exported pool this tool could not read',
      ],
    ])('refuses %s', async (_case, fixture, reason) => {
      await expect(poolCreate.plan(poolSystem(fixture as Fixture).ctx, mirrorArgs)).rejects.toThrow(reason);
    });

    it('names every disk refused, not only the first', async () => {
      const { ctx } = poolSystem({ boot: { value: ['sdb'] }, unused: { value: [unusedRow('sdb')] } });
      await expect(poolCreate.plan(ctx, mirrorArgs)).rejects.toThrow(
        'Refusing to erase any disk, so nothing is created: "sdb" is a disk of the boot pool; "sdc" is not listed as unused',
      );
    });

    it.each([
      ['disk.query', { disks: [{ fails: new Error('connection dropped') }] }],
      ['boot.get_disks', { boot: { fails: new Error('connection dropped') } }],
      ['disk.details', { unused: { fails: new Error('connection dropped') } }],
    ])('refuses every disk where %s fails', async (_method, fixture) => {
      await expect(poolCreate.plan(poolSystem(fixture as Fixture).ctx, mirrorArgs)).rejects.toThrow(
        'whether they are free could not be read (connection dropped)',
      );
    });

    it('refuses every disk where a check answers with something it cannot read', async () => {
      const { ctx } = poolSystem({
        boot: { value: ['sda', 7] },
        unused: { value: { used: [], unused: [] } },
      });
      await expect(poolCreate.plan(ctx, mirrorArgs)).rejects.toThrow(
        '`boot.get_disks` and `disk.details` answered with something other than a list',
      );
    });

    it('refuses a name a pool already has, matched on the response', async () => {
      const { ctx } = poolSystem({ pools: [{ value: [createdRow({ name: 'other' }), createdRow()] }] });
      await expect(poolCreate.plan(ctx, mirrorArgs)).rejects.toThrow('A pool named "tank" already exists');
      const free = poolSystem({ pools: [{ value: [createdRow({ name: 'other' })] }] });
      await expect(poolCreate.plan(free.ctx, mirrorArgs)).resolves.toHaveLength(5);
    });

    it('refuses a name the system does not accept, with its reason', async () => {
      const { ctx } = poolSystem({ validate: { fails: new Error('Invalid pool name') } });
      await expect(poolCreate.plan(ctx, mirrorArgs)).rejects.toThrow(
        '"tank" is not a pool name the system accepts: Invalid pool name',
      );
      const unconfirmed = poolSystem({ validate: { value: null } });
      await expect(poolCreate.plan(unconfirmed.ctx, mirrorArgs)).rejects.toThrow('did not confirm "tank"');
    });

    it('rejects arguments it cannot read before making any call', async () => {
      const { ctx, query, call } = poolSystem();
      await expect(poolCreate.plan(ctx, { ...mirrorArgs, layout: 'DRAID2' })).rejects.toThrow('"layout"');
      expect(query).not.toHaveBeenCalled();
      expect(call).not.toHaveBeenCalled();
    });
  });

  describe('execute', () => {
    const executePools: Answer[] = [{ value: [createdRow()] }];

    it('checks the disks again, then starts the job with the params the plan named', async () => {
      const { ctx, call, start, track } = poolSystem({ pools: executePools });
      await poolCreate.execute(ctx, mirrorArgs);
      expect(call.mock.calls.map(([method]) => method)).toEqual(['boot.get_disks', 'disk.details']);
      expect(start).toHaveBeenCalledWith('pool.create', [
        { name: 'tank', encryption: false, topology: { data: [{ type: 'MIRROR', disks: ['sdb', 'sdc'] }] } },
      ]);
      expect(track).toHaveBeenCalledWith(91);
    });

    it('refuses before anything is sent where a disk joined a pool after the plan', async () => {
      const { ctx, start } = poolSystem({
        disks: [{ value: [disk('sdb', { pool: 'data' }), disk('sdc')] }],
        pools: executePools,
      });
      await expect(poolCreate.execute(ctx, mirrorArgs)).rejects.toThrow('"sdb" belongs to pool "data"');
      expect(start).not.toHaveBeenCalled();
    });

    it('refuses before anything is sent where a name refers to a different disk than the one approved', async () => {
      const { ctx, start } = poolSystem({
        disks: [{ value: [disk('sdb', { serial: 'SN-swapped' }), disk('sdc')] }],
        pools: executePools,
      });
      await expect(poolCreate.execute(ctx, mirrorArgs)).rejects.toThrow('"sdb" has serial "SN-swapped", not "SN-sdb"');
      expect(start).not.toHaveBeenCalled();
    });

    it('refuses before anything is sent where a check cannot be read', async () => {
      const { ctx, start } = poolSystem({ boot: { fails: new Error('timeout') }, pools: executePools });
      await expect(poolCreate.execute(ctx, mirrorArgs)).rejects.toThrow('could not be read (timeout)');
      expect(start).not.toHaveBeenCalled();
    });

    it('reports the pool as the system created it, in the listings\' fields', async () => {
      const { ctx } = poolSystem({ pools: executePools });
      expect(await poolCreate.execute(ctx, mirrorArgs)).toEqual({
        name: 'tank',
        layout: 'MIRROR',
        vdevs: [[named('sdb'), named('sdc')]],
        pool_lookup: 'FOUND',
        pool_read_error: null,
        pool: {
          name: 'tank',
          status: 'ONLINE',
          healthy: true,
          size_bytes: 990 * GiB,
          allocated_bytes: GiB,
          free_bytes: 989 * GiB,
          vdevs: [
            {
              category: 'data',
              name: 'mirror-0',
              type: 'MIRROR',
              status: 'ONLINE',
              disk: null,
              ...noCounts,
              devices: [
                { name: 'sdb1', type: 'DISK', status: 'ONLINE', disk: 'sdb', ...noCounts, devices: [] },
                { name: 'sdc1', type: 'DISK', status: 'ONLINE', disk: 'sdc', ...noCounts, devices: [] },
              ],
            },
          ],
        },
        watched_seconds: 30,
        job_id: 91,
        ended: true,
        succeeded: true,
        job_state: 'SUCCESS',
        error: null,
        finished_at: '2025-08-24T01:46:40.000Z',
        watch_error: null,
      });
    });

    it('reads absent pool fields as null rather than dropping them', async () => {
      const { ctx } = poolSystem({ pools: [{ value: [{ name: 'tank', topology: null }] }] });
      expect(await poolCreate.execute(ctx, mirrorArgs)).toMatchObject({
        pool: { name: 'tank', status: null, healthy: null, size_bytes: null, vdevs: [] },
      });
    });

    it('reports a creation still running when the watch ran out, without calling it a failure', async () => {
      vi.useFakeTimers();
      try {
        const { ctx } = poolSystem({ pools: [{ value: [] }], job: concat(of(jobAt('RUNNING')), NEVER) });
        const pending = poolCreate.execute(ctx, mirrorArgs);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(await pending).toMatchObject({
          ended: false,
          succeeded: null,
          job_state: 'RUNNING',
          pool_lookup: 'NOT_FOUND',
          pool: null,
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('reports a refusal the job recorded as an ended run that did not succeed', async () => {
      const { ctx } = poolSystem({
        pools: [{ value: [] }],
        job: of(jobAt('FAILED', { error: 'disk sdb is in use' })),
      });
      expect(await poolCreate.execute(ctx, mirrorArgs)).toMatchObject({
        ended: true,
        succeeded: false,
        error: 'disk sdb is in use',
        pool: null,
      });
    });

    it('does not fail where the read after the watch could not be made', async () => {
      const { ctx } = poolSystem({ pools: [{ fails: new Error('connection dropped') }] });
      expect(await poolCreate.execute(ctx, mirrorArgs)).toMatchObject({
        pool_lookup: 'UNREADABLE',
        pool_read_error: 'connection dropped',
        pool: null,
        ended: true,
      });
    });

    it('keeps the job id where following the job failed after it was seen', async () => {
      const { ctx } = poolSystem({
        pools: executePools,
        job: concat(of(jobAt('RUNNING')), throwError(() => new Error('connection dropped'))),
      });
      expect(await poolCreate.execute(ctx, mirrorArgs)).toMatchObject({ job_id: 91, ended: false });
    });

    it('establishes nothing from a job it never saw, and still reads the pool', async () => {
      const { ctx, track } = poolSystem({ pools: executePools, started: EMPTY });
      expect(await poolCreate.execute(ctx, mirrorArgs)).toMatchObject({
        job_id: null,
        ended: false,
        pool_lookup: 'FOUND',
      });
      expect(track).not.toHaveBeenCalled();
    });

    it('lets a rejected call fail, since there is then no job to report on', async () => {
      const { ctx } = poolSystem({ pools: executePools, started: throwError(() => new Error('not authorised')) });
      await expect(poolCreate.execute(ctx, mirrorArgs)).rejects.toThrow('not authorised');
    });

    it('rejects arguments it cannot read before making any call', async () => {
      const { ctx, query, start } = poolSystem();
      await expect(poolCreate.execute(ctx, withDisks({ ...mirrorArgs, vdevs: [['sdb']] }))).rejects.toThrow(
        'needs at least 2',
      );
      expect(query).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
    });
  });
});
