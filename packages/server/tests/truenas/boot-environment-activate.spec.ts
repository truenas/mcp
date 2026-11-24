import { beforeAll, expect, it } from 'vitest';
import { e2eName, useJourney } from './journey';
import { needs } from './needs';

/**
 * Tier 4, a journey (journey.ts) for boot_environment_activate, on an
 * appliance only: it marks a clone of the running boot environment for the
 * next boot, read back through boot_pool_status and the suite's client, and
 * does not reboot. Teardown marks the environment that was marked before
 * again, then destroys the clone; the revert before the next spec undoes
 * whatever that leaves.
 */

needs('appliance').describe('boot_environment_activate on a real TrueNAS system', () => {
  const journey = useJourney();
  const clone = e2eName('be');
  let running = '';
  let next = '';
  journey.created({
    what: `boot environment ${clone}`,
    async remove(admin) {
      const marked = (await admin.bootEnvironments()).find((row) => row.name === clone)?.activated;
      if (marked === true && next !== '') {
        await admin.activateBootEnvironment(next);
      }
      await admin.destroyBootEnvironment(clone);
    },
    exists: async (admin) => (await admin.bootEnvironments()).some((row) => row.name === clone),
  });

  beforeAll(async () => {
    const admin = journey.admin();
    const rows = await admin.bootEnvironments();
    running = rows.find((row) => row.active === true)?.name ?? '';
    next = rows.find((row) => row.activated === true)?.name ?? '';
    if (running === '' || next === '') {
      throw new Error(`the suite's client reads no running or no marked boot environment: ${JSON.stringify(rows)}`);
    }
    await admin.cloneBootEnvironment(running, clone);
  }, 120_000);

  it('plans without marking, then marks the clone for the next boot and reboots nothing', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'boot_environment_activate',
      args: { name: clone },
      planned: async (plan) => {
        expect(plan).toContain(
          `Mark boot environment "${clone}" for the next boot. "${running}" is running now, and "${next}" is ` +
            `marked for the next boot. After the call, "${clone}" is the environment the next boot starts from ` +
            `in place of "${next}".`,
        );
        expect(plan).toContain('NOTHING IS DELETED AND THE SYSTEM IS NOT REBOOTED');
        expect((await admin.bootEnvironments()).find((row) => row.name === clone)).toMatchObject({ activated: false });
      },
      reads: { name: clone, active: false, active_on_reboot: true },
    });

    expect(value).toMatchObject({
      name: clone,
      lookup: 'FOUND',
      running_environment: running,
      previous_next_boot: next,
      previously_active_on_reboot: false,
      resulting_active_on_reboot: true,
      changed: true,
    });
    const rows = await admin.bootEnvironments();
    expect(rows.find((row) => row.name === clone)).toMatchObject({ active: false, activated: true });
    expect(rows.find((row) => row.name === running)).toMatchObject({ active: true });
    expect(rows.filter((row) => row.activated === true).map((row) => row.name)).toEqual([clone]);
  });
});
