import { beforeAll, expect, it } from 'vitest';
import { e2eName, useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';

/**
 * Tier 4, an update journey (journey.ts): nvmeof_subsystem_update planned,
 * confirmed and read back off a real TrueNAS through nvmeof_list and the
 * suite's own client, on a subsystem the spec makes through the suite's
 * client admitting any host, with no namespace and on no port, so nothing
 * can reach it. The update restricts it to the hosts allowed onto it, of
 * which it has none. It needs `nvmeof`, so it skips on the appliance runner,
 * a VM. Teardown removes the subsystem.
 */

needs('nvmeof', 'pool').describe('nvmeof_subsystem_update on a real TrueNAS system', () => {
  const journey = useJourney();
  const name = e2eName('nvsu');
  let id = 0;
  journey.created({
    what: `NVMe-oF subsystem ${name}`,
    remove: (admin) => admin.deleteNvmeofSubsystem(name),
    exists: async (admin) => (await admin.nvmeofSubsystem(name)) !== null,
  });

  beforeAll(async () => {
    id = await journey.admin().createNvmeofSubsystem(name, true);
  }, 60_000);

  it('plans without changing, then stops admitting any host, as the plan said', async () => {
    const admin = journey.admin();
    const before = await admin.nvmeofSubsystem(name);
    expect(before).toMatchObject({ id, allow_any_host: true });
    const { value } = await journey.actThenRead({
      tool: 'nvmeof_subsystem_update',
      args: { id, allow_any_host: false },
      planned: async (plan) => {
        expect(plan).toContain(
          `- [${SYSTEM}] Change the NVMe-oF subsystem named "${name}" (id ${id}): allow_any_host false (now true).`,
        );
        expect(plan).toContain('A host that could connect only because it allowed any host loses access.');
        expect(await admin.nvmeofSubsystem(name)).toEqual(before);
      },
      reads: { id, name, allow_any_host: false },
    });

    expect(value).toMatchObject({
      id,
      lookup: 'FOUND',
      resulting: { allow_any_host: false },
      changed: true,
      confirmed: true,
    });
    expect(await admin.nvmeofSubsystem(name)).toMatchObject({ id, allow_any_host: false });
  });
});
