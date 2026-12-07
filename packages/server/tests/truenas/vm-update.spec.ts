import { expect, it } from 'vitest';
import { VM_MEMORY_MIB } from './admin-vm';
import { useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';
import { useMachine } from './vm-fixture';

/**
 * Tier 4, an update journey (journey.ts): vm_update planned, confirmed and
 * read back off a real TrueNAS through vms_list and the suite's own client,
 * on a stopped machine the spec makes (vm-fixture.ts). The update gives it two
 * vCPUs and twice the memory; stopped, nothing runs on the old values.
 * Teardown deletes the machine with its zvol, then its dataset.
 */

const MEMORY = VM_MEMORY_MIB * 2;

needs('virtualization', 'pool').describe('vm_update on a real TrueNAS system', () => {
  const journey = useJourney();
  const machine = useMachine(journey, 'vmup');

  it('plans without changing, then sets the vCPUs and memory the plan named', async () => {
    const admin = journey.admin();
    const id = machine.id();
    const before = await admin.vm(machine.name);
    expect(before).toMatchObject({ id, vcpus: 1, memory: VM_MEMORY_MIB });
    const { value } = await journey.actThenRead({
      tool: 'vm_update',
      args: { vm: id, vcpus: 2, memory: MEMORY },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Change the virtual machine "${machine.name}" (id ${id}).`);
        expect(plan).toContain('`vcpus`: 1 → 2.');
        expect(plan).toContain(`\`memory\`: ${VM_MEMORY_MIB} → ${MEMORY}.`);
        expect(plan).toContain('It read as `STOPPED` when this plan was made');
        expect(await admin.vm(machine.name)).toEqual(before);
      },
      reads: { id, name: machine.name, vcpus: 2, memory_bytes: MEMORY * 1024 * 1024 },
    });

    expect(value).toMatchObject({
      vm_id: id,
      lookup: 'FOUND',
      vm: { vcpus: 2, memory: MEMORY },
      confirmed: true,
      pending_until_next_start: false,
    });
    expect(await admin.vm(machine.name)).toMatchObject({ id, vcpus: 2, memory: MEMORY, state: 'STOPPED' });
  });
});
