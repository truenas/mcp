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
 * vCPUs and twice the memory, then a named CPU model, then the host's own CPU,
 * which clears the model; stopped, nothing runs on the old values.
 * Teardown deletes the machine with its zvol, then its dataset.
 */

const MEMORY = VM_MEMORY_MIB * 2;

/** One of libvirt's x86 models, so one every x86 system offers. */
const MODEL = 'Haswell';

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

  it('sets a CPU model, then clears it by moving to HOST-PASSTHROUGH in one call', async () => {
    const admin = journey.admin();
    const id = machine.id();
    const before = await admin.vm(machine.name);
    const custom = await journey.actThenRead({
      tool: 'vm_update',
      args: { vm: id, cpu_mode: 'CUSTOM', cpu_model: MODEL },
      planned: async (plan) => {
        expect(plan).toContain(`\`cpu_model\`: none → "${MODEL}".`);
        expect(await admin.vm(machine.name)).toEqual(before);
      },
      reads: { id, cpu_mode: 'CUSTOM', cpu_model: MODEL, cpu_model_reported: true },
    });
    expect(custom.value).toMatchObject({ confirmed: true, pending_until_next_start: false });

    const host = await journey.actThenRead({
      tool: 'vm_update',
      args: { vm: id, cpu_mode: 'HOST-PASSTHROUGH' },
      planned: async (plan) => {
        expect(plan).toContain('`cpu_mode`: CUSTOM → HOST-PASSTHROUGH.');
        expect(plan).toContain(`THE STORED MODEL "${MODEL}" IS CLEARED.`);
        expect(await admin.vm(machine.name)).toMatchObject({ cpuMode: 'CUSTOM', cpuModel: MODEL });
      },
      reads: { id, cpu_mode: 'HOST-PASSTHROUGH', cpu_model: null, cpu_model_reported: true },
    });
    expect(host.value).toMatchObject({
      previous: { cpu_mode: 'CUSTOM', cpu_model: MODEL },
      vm: { cpu_mode: 'HOST-PASSTHROUGH', cpu_model: null },
      confirmed: true,
    });
    expect(await admin.vm(machine.name)).toMatchObject({ cpuMode: 'HOST-PASSTHROUGH', cpuModel: null });
  });
});
