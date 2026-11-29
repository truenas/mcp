import { describe, expect, it } from 'vitest';
import { Role } from '@/interfaces';
import { fakeSystem, failingSystem, wireDate } from '@/testing/fake-systems';
import { bootEnvironmentActivate, bootPoolStatus } from '@/tools/index';

describe('boot_pool_status', () => {
  /** A `boot.get_state` payload, healthy and complete unless overridden. */
  const state = (over: Record<string, unknown> = {}) => ({
    name: 'boot-pool',
    status: 'ONLINE',
    path: '/',
    scan: { function: 'SCRUB', state: 'FINISHED', errors: 0 },
    expand: null,
    is_upgraded: true,
    healthy: true,
    warning: false,
    status_code: null,
    status_detail: null,
    size: 240_057_409_536,
    allocated: 12_884_901_888,
    free: 227_172_507_648,
    freeing: 0,
    ...over,
  });

  /** One `boot.environment.query` row. */
  const environment = (over: Record<string, unknown> = {}) => ({
    id: '25.10.0',
    dataset: 'boot-pool/ROOT/25.10.0',
    active: true,
    activated: true,
    created: wireDate('2026-08-01T10:00:00Z'),
    used_bytes: 3_221_225_472,
    used: '3 GiB',
    keep: false,
    can_activate: true,
    ...over,
  });

  const reported = async (
    poolState: unknown,
    environments: unknown = [environment()],
  ): Promise<Record<string, unknown>> => {
    const { ctx } = fakeSystem({
      ['boot.get_state']: poolState,
      ['boot.environment.query']: environments,
    });
    return (await bootPoolStatus.handler(ctx, {})) as Record<string, unknown>;
  };

  const pool = async (over: Record<string, unknown> = {}) =>
    (await reported(state(over)))['pool'] as Record<string, unknown>;

  const entries = async (rows: unknown) =>
    ((await reported(state(), rows))['environments'] as Record<string, unknown>)[
      'entries'
    ] as Record<string, unknown>[];

  it('is read-only and requires no arguments', () => {
    expect(bootPoolStatus.mutating).toBe(false);
    expect(bootPoolStatus.inputSchema).toEqual({ type: 'object', properties: {} });
  });

  it('reports the boot pool, its health and its space', async () => {
    expect(await pool()).toEqual({
      unavailable: null,
      name: 'boot-pool',
      status: 'ONLINE',
      healthy: true,
      warning: false,
      status_code: null,
      status_detail: null,
      features_current: true,
      size_bytes: 240_057_409_536,
      allocated_bytes: 12_884_901_888,
      free_bytes: 227_172_507_648,
    });
  });

  it('never reports the scan or expansion record, in any form', async () => {
    const section = await pool();
    expect(section['scan']).toBeUndefined();
    expect(section['expand']).toBeUndefined();
    expect(JSON.stringify(section)).not.toContain('SCRUB');
  });

  it('reports healthy and warning independently, so a healthy pool can warn', async () => {
    expect(await pool({ healthy: true, warning: true })).toMatchObject({
      healthy: true,
      warning: true,
    });
  });

  it('reports an unhealthy pool with the code and detail the system gave', async () => {
    expect(
      await pool({
        status: 'DEGRADED',
        healthy: false,
        warning: true,
        status_code: 'FAULTED_DEV',
        status_detail: 'One or more devices has been taken offline.',
      }),
    ).toMatchObject({
      status: 'DEGRADED',
      healthy: false,
      warning: true,
      status_code: 'FAULTED_DEV',
      status_detail: 'One or more devices has been taken offline.',
    });
  });

  it('passes a status it does not recognise through as the system spelled it', async () => {
    expect(await pool({ status: 'SUSPENDED' })).toMatchObject({ status: 'SUSPENDED' });
  });

  it('reports healthy and warning as null where the system reported no boolean', async () => {
    expect(await pool({ healthy: 'yes', warning: null })).toMatchObject({
      healthy: null,
      warning: null,
    });
  });

  it('reports a pool behind on features as false, not as unreported', async () => {
    expect(await pool({ is_upgraded: false })).toMatchObject({ features_current: false });
  });

  it('distinguishes a pool that did not report its upgrade state from one that is behind', async () => {
    // Deleted rather than set to undefined: `is_upgraded` is optional in the
    // payload, and a system that is not on a version that reports it sends no
    // key at all.
    const withoutUpgradeState: Record<string, unknown> = { ...state() };
    delete withoutUpgradeState['is_upgraded'];
    const section = (await reported(withoutUpgradeState))['pool'] as Record<string, unknown>;
    expect(section['features_current']).toBeNull();
    expect(section['features_current']).not.toBe(false);
  });

  it('reports a size the system did not send as null', async () => {
    expect(await pool({ size: null, allocated: 'lots', free: undefined })).toMatchObject({
      size_bytes: null,
      allocated_bytes: null,
      free_bytes: null,
    });
  });

  it('reports the environments, naming which is active and which boots next', async () => {
    expect(await entries([environment(), environment({ id: '25.04.1', active: false, activated: false })]))
      .toEqual([
        {
          name: '25.10.0',
          active: true,
          active_on_reboot: true,
          size_bytes: 3_221_225_472,
          created_at: '2026-08-01T10:00:00.000Z',
        },
        {
          name: '25.04.1',
          active: false,
          active_on_reboot: false,
          size_bytes: 3_221_225_472,
          created_at: '2026-08-01T10:00:00.000Z',
        },
      ]);
  });

  it('reads created_at from the $date envelope only, never from text or a bare number', async () => {
    const rows = await entries([
      environment({ created: '2026-08-01T10:00:00' }),
      environment({ created: 1_785_578_400_000 }),
      environment({ created: { $date: 'soon' } }),
    ]);
    expect(rows.map((row) => row['created_at'])).toEqual([null, null, null]);
  });

  it('keeps active and active_on_reboot apart on an environment activated but not booted', async () => {
    expect(await entries([environment({ active: false, activated: true })])).toEqual([
      expect.objectContaining({ active: false, active_on_reboot: true }),
    ]);
  });

  it('reports an environment field the system did not send as null', async () => {
    expect(
      await entries([environment({ id: '', active: 1, used_bytes: null, created: null })]),
    ).toEqual([{ name: null, active: null, active_on_reboot: true, size_bytes: null, created_at: null }]);
  });

  it('keeps an entry it cannot read at all, as a row of nulls', async () => {
    expect(await entries([environment(), 'not an environment'])).toEqual([
      expect.objectContaining({ name: '25.10.0' }),
      { name: null, active: null, active_on_reboot: null, size_bytes: null, created_at: null },
    ]);
  });

  it('reports a system holding no boot environments as an empty list, not as unread', async () => {
    const section = (await reported(state(), []))['environments'] as Record<string, unknown>;
    expect(section).toEqual({ unavailable: null, entries: [] });
  });

  it('reports the environments as unread where the system answered with no list', async () => {
    const section = (await reported(state(), { id: '25.10.0' }))['environments'] as Record<
      string,
      unknown
    >;
    expect(section['entries']).toBeNull();
    expect(section['unavailable']).toBe('the system answered with something other than a list of boot environments');
  });

  it('reports the pool as unread where the system answered with no pool state', async () => {
    const section = (await reported('boot-pool'))['pool'] as Record<string, unknown>;
    expect(section).toEqual({
      unavailable: 'the system did not answer with a boot pool state',
      name: null,
      status: null,
      healthy: null,
      warning: null,
      status_code: null,
      status_detail: null,
      features_current: null,
      size_bytes: null,
      allocated_bytes: null,
      free_bytes: null,
    });
  });

  it('still answers the environments where the pool read failed', async () => {
    const { ctx } = failingSystem(
      { ['boot.environment.query']: [environment()] },
      { ['boot.get_state']: new Error('boot pool unavailable') },
    );
    const result = (await bootPoolStatus.handler(ctx, {})) as Record<string, unknown>;
    expect(result['pool']).toMatchObject({
      unavailable: 'boot pool unavailable',
      healthy: null,
      status: null,
    });
    expect((result['environments'] as Record<string, unknown>)['entries']).toEqual([
      expect.objectContaining({ name: '25.10.0' }),
    ]);
  });

  it('still answers the pool where the environment read failed', async () => {
    const { ctx } = failingSystem(
      { ['boot.get_state']: state() },
      { ['boot.environment.query']: { reason: 'no such method' } },
    );
    const result = (await bootPoolStatus.handler(ctx, {})) as Record<string, unknown>;
    expect(result['environments']).toEqual({ unavailable: 'no such method', entries: null });
    expect(result['pool']).toMatchObject({ unavailable: null, name: 'boot-pool', healthy: true });
  });

  it('names a failure that carried no text of its own rather than reporting nothing', async () => {
    const { ctx } = failingSystem(
      { ['boot.environment.query']: [] },
      { ['boot.get_state']: {} },
    );
    const result = (await bootPoolStatus.handler(ctx, {})) as Record<string, unknown>;
    expect((result['pool'] as Record<string, unknown>)['unavailable']).toBe(
      'the system reported no reason',
    );
  });

  it('points at the tool that activates an environment', () => {
    expect(bootPoolStatus.description).toContain('`boot_environment_activate` marks one of these environments');
  });
});

describe('boot_environment_activate', () => {
  /** One `boot.environment.query` row, the running and marked one unless overridden. */
  const environment = (over: Record<string, unknown> = {}) => ({
    id: '25.10.1',
    dataset: 'boot-pool/ROOT/25.10.1',
    active: true,
    activated: true,
    created: wireDate('2026-09-01T10:00:00Z'),
    used_bytes: 3_221_225_472,
    used: '3 GiB',
    keep: false,
    can_activate: true,
    ...over,
  });

  /** A system running a bad update, 25.10.1, with the previous version still installed. */
  const installed = [environment(), environment({ id: '25.10.0', active: false, activated: false })];

  /** What `boot.environment.activate` answers with: the environment, now marked. */
  const activated = environment({ id: '25.10.0', active: false, activated: true });

  const system = (over: Partial<Record<string, unknown>> = {}) =>
    fakeSystem({ 'boot.environment.query': installed, 'boot.environment.activate': activated, ...over });

  const rollBack = { name: '25.10.0' };

  it('is a reversible mutating tool needing full access', () => {
    expect(bootEnvironmentActivate).toMatchObject({
      name: 'boot_environment_activate',
      mutating: true,
      destructiveness: 'reversible',
      requiredRole: Role.Full,
    });
    expect((bootEnvironmentActivate.inputSchema as { required: string[] }).required).toEqual(['name']);
  });

  it('says it deletes nothing and does not reboot, and names system_reboot', () => {
    expect(bootEnvironmentActivate.description).toContain('NOTHING IS DELETED AND THE SYSTEM IS NOT REBOOTED');
    expect(bootEnvironmentActivate.description).toContain('`system_reboot`');
    expect(bootEnvironmentActivate.resultGuidance).toContain('`resulting_active_on_reboot` FALSE IS NOT A SUCCESS');
  });

  describe('argument validation', () => {
    it('requires a non-empty name, and keeps it exactly as written', () => {
      for (const bad of [{}, { name: '' }, { name: '   ' }, { name: 25 }]) {
        expect(() => bootEnvironmentActivate.normalizeArgs?.(bad)).toThrow(/"name" is required/);
      }
      expect(bootEnvironmentActivate.normalizeArgs?.({ name: ' 25.10.0', systems: 'all' })).toEqual({
        name: ' 25.10.0',
      });
    });
  });

  describe('the plan it returns', () => {
    it('is the read and the activation, sending the name as the id', async () => {
      const { ctx, query } = system();
      const steps = await bootEnvironmentActivate.plan(ctx, rollBack);
      expect(steps.map((step) => step.method)).toEqual(['boot.environment.query', 'boot.environment.activate']);
      expect(steps[0].params).toEqual([[], {}]);
      expect(query).toHaveBeenCalledWith('boot.environment.query');
      expect(steps[0].description).toContain('Changes nothing.');
      expect(steps[1].params).toEqual([{ id: '25.10.0' }]);
    });

    it('names what is running, what boots next now, and what boots next after', async () => {
      const [, step] = await bootEnvironmentActivate.plan(system().ctx, rollBack);
      expect(step.description).toContain(
        'Mark boot environment "25.10.0" for the next boot. "25.10.1" is running now, and "25.10.1" is marked ' +
          'for the next boot. After the call, "25.10.0" is the environment the next boot starts from in place of ' +
          '"25.10.1".',
      );
      expect(step.description).toContain('NOTHING IS DELETED AND THE SYSTEM IS NOT REBOOTED');
      expect(step.description).not.toContain('may be rejected');
    });

    it('says when the environment is already marked, without calling it an error', async () => {
      const [, step] = await bootEnvironmentActivate.plan(system().ctx, { name: '25.10.1' });
      expect(step.description).toContain(
        '"25.10.1" is already marked for the next boot, so this is not expected to change which environment ' +
          'boots next, and this tool does not treat it as an error',
      );
    });

    it('says what it could not establish rather than guessing', async () => {
      const unread = [
        environment({ active: 'yes', activated: null }),
        environment({ id: '25.10.0', active: false, activated: 'no', can_activate: undefined }),
      ];
      const [, step] = await bootEnvironmentActivate.plan(system({ 'boot.environment.query': unread }).ctx, rollBack);
      expect(step.description).toContain(
        'which environment is running now could not be established, and which environment is marked for the ' +
          'next boot could not be established. After the call, "25.10.0" is the environment the next boot starts ' +
          'from. Whether "25.10.0" is already marked could not be read.',
      );
      expect(step.description).toContain('Whether the system can activate it could not be read');
    });

    it('fails where the environments could not be read', async () => {
      const failing = failingSystem({}, { 'boot.environment.query': new Error('busy') });
      await expect(bootEnvironmentActivate.plan(failing.ctx, rollBack)).rejects.toThrow(
        'The boot environments could not be read (busy), so nothing is planned',
      );
      await expect(
        bootEnvironmentActivate.plan(system({ 'boot.environment.query': { id: '25.10.0' } }).ctx, rollBack),
      ).rejects.toThrow('(the system answered with something other than a list of boot environments)');
    });

    it('fails on a name no listed environment has, matched exactly', async () => {
      for (const name of ['24.04.2', '25.10', ' 25.10.0']) {
        await expect(bootEnvironmentActivate.plan(system().ctx, { name })).rejects.toThrow(
          `No boot environment named "${name}" on this system`,
        );
      }
    });

    it('refuses an environment the system says cannot be activated', async () => {
      const refused = [installed[0], environment({ id: '25.10.0', active: false, activated: false, can_activate: false })];
      await expect(
        bootEnvironmentActivate.plan(system({ 'boot.environment.query': refused }).ctx, rollBack),
      ).rejects.toThrow('The system reports boot environment "25.10.0" cannot be activated (can_activate is false)');
    });
  });

  describe('what it reports', () => {
    it('reads, then sends exactly what the plan named', async () => {
      const { ctx, call, query } = system();
      const steps = await bootEnvironmentActivate.plan(system().ctx, rollBack);
      await bootEnvironmentActivate.execute(ctx, rollBack);
      expect(query).toHaveBeenCalledWith(steps[0].method);
      expect(call).toHaveBeenCalledTimes(1);
      expect(call).toHaveBeenCalledWith(steps[1].method, steps[1].params);
    });

    it('reports the move off the read and the response', async () => {
      expect(await bootEnvironmentActivate.execute(system().ctx, rollBack)).toEqual({
        name: '25.10.0',
        lookup: 'FOUND',
        lookup_error: null,
        running_environment: '25.10.1',
        previous_next_boot: '25.10.1',
        previously_active_on_reboot: false,
        resulting_active_on_reboot: true,
        changed: true,
      });
    });

    it('reports an environment already marked as unchanged', async () => {
      const result = await bootEnvironmentActivate.execute(
        system({ 'boot.environment.activate': installed[0] }).ctx,
        { name: '25.10.1' },
      );
      expect(result).toMatchObject({
        previously_active_on_reboot: true,
        resulting_active_on_reboot: true,
        changed: false,
      });
    });

    it('reports a response not marking the environment as such, not as a success', async () => {
      const result = await bootEnvironmentActivate.execute(
        system({ 'boot.environment.activate': { ...activated, activated: false } }).ctx,
        rollBack,
      );
      expect(result).toMatchObject({ resulting_active_on_reboot: false, changed: false });
    });

    it('activates anyway where the read fails or lists no such environment', async () => {
      const failing = failingSystem({ 'boot.environment.activate': activated }, { 'boot.environment.query': { reason: 'busy' } });
      expect(await bootEnvironmentActivate.execute(failing.ctx, rollBack)).toMatchObject({
        lookup: 'UNREADABLE',
        lookup_error: 'busy',
        running_environment: null,
        previous_next_boot: null,
        previously_active_on_reboot: null,
        resulting_active_on_reboot: true,
        changed: null,
      });
      expect(failing.call).toHaveBeenCalledWith('boot.environment.activate', [{ id: '25.10.0' }]);
      const gone = await bootEnvironmentActivate.execute(
        system({ 'boot.environment.query': [installed[0]] }).ctx,
        rollBack,
      );
      expect(gone).toMatchObject({ lookup: 'NOT_FOUND', previously_active_on_reboot: null, changed: null });
    });

    it('reports nothing it could not read off the response', async () => {
      const result = await bootEnvironmentActivate.execute(system({ 'boot.environment.activate': null }).ctx, rollBack);
      expect(result).toMatchObject({ resulting_active_on_reboot: null, changed: null });
    });
  });
});
