import { expect, it } from 'vitest';
import { e2eName, useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';

/**
 * Tier 4, a create journey (journey.ts): nvmeof_subsystem_create planned,
 * confirmed and read back off a real TrueNAS through nvmeof_list and the
 * suite's own client. The subsystem admits only hosts allowed onto it, of
 * which it has none, and has no namespace and no port, so it serves nothing.
 * The system derives its NQN, which nvmeof_list must report as the create
 * did. It needs `nvmeof`, so it skips on the appliance runner, a VM. Teardown
 * removes the subsystem.
 */

needs('nvmeof', 'pool').describe('nvmeof_subsystem_create on a real TrueNAS system', () => {
  const journey = useJourney();
  const name = e2eName('nvsc');
  journey.created({
    what: `NVMe-oF subsystem ${name}`,
    remove: (admin) => admin.deleteNvmeofSubsystem(name),
    exists: async (admin) => (await admin.nvmeofSubsystem(name)) !== null,
  });

  it('plans without creating, then creates the subsystem the plan named', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'nvmeof_subsystem_create',
      args: { name, allow_any_host: false },
      planned: async (plan) => {
        expect(plan).toContain(
          `- [${SYSTEM}] Create an NVMe-oF subsystem, name ${JSON.stringify(name)}, allow_any_host false.`,
        );
        expect(plan).toContain('`subnqn` is not sent, so the system derives the NQN hosts connect to');
        expect(plan).toContain('It admits only hosts explicitly allowed onto it may connect (allow_any_host false)');
        expect(await admin.nvmeofSubsystem(name)).toBeNull();
      },
      reads: (created) => ({
        name,
        nqn: (created as { subsystem: { subnqn: string } }).subsystem.subnqn,
        allow_any_host: false,
      }),
    });

    expect(value).toMatchObject({
      subsystem: { name, subnqn: expect.any(String), allow_any_host: false },
      confirmed: true,
    });
    const subnqn = (value as { subsystem: { subnqn: string } }).subsystem.subnqn;
    expect(await admin.nvmeofSubsystem(name)).toMatchObject({ name, subnqn, allow_any_host: false });
  });
});
