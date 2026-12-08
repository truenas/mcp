import { expect, it } from 'vitest';
import { VM_MEMORY_MIB } from './admin-vm';
import { e2eVmName, useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';
import { useMachine } from './vm-fixture';

/**
 * Tier 4, a create journey (journey.ts): vm_clone planned, confirmed and read
 * back off a real TrueNAS through vms_list and the suite's own client, from a
 * stopped machine the spec makes (vm-fixture.ts), under a name the spec
 * chooses. The clone gets a disk of its own, on a zvol the middleware makes
 * beside the source's, and the source keeps its disk. Teardown deletes the
 * clone with its zvol first, then the source and its dataset.
 */

needs('virtualization', 'pool').describe('vm_clone on a real TrueNAS system', () => {
  const journey = useJourney();
  const machine = useMachine(journey, 'vmcl');
  const cloneName = e2eVmName('vmcc');
  journey.created({
    what: `VM ${cloneName}`,
    remove: (admin) => admin.deleteVm(cloneName),
    exists: async (admin) => (await admin.vm(cloneName)) !== null,
  });

  it('plans without cloning, then makes the clone the plan named', async () => {
    const admin = journey.admin();
    const id = machine.id();
    const sourceDisks = [`/dev/zvol/${machine.zvol}`];
    expect(await admin.vmDiskPaths(id)).toEqual(sourceDisks);
    const { value } = await journey.actThenRead({
      tool: 'vm_clone',
      args: { vm: id, name: cloneName },
      planned: async (plan) => {
        expect(plan).toContain(
          `- [${SYSTEM}] Clone the virtual machine "${machine.name}" (id ${id}), which is READ AND COPIED AND NOT CHANGED.`,
        );
        expect(plan).toContain(`The clone is created under the name you gave, "${cloneName}".`);
        expect(await admin.vm(cloneName)).toBeNull();
      },
      reads: {
        name: cloneName,
        source: 'vm',
        state: 'STOPPED',
        vcpus: 1,
        memory_bytes: VM_MEMORY_MIB * 1024 * 1024,
      },
    });

    expect(value).toMatchObject({
      source_vm_id: id,
      source_vm_name: machine.name,
      source_lookup: 'FOUND',
      requested_name: cloneName,
      call_result: true,
      clone_name: cloneName,
    });
    const cloneId = (value as { clone_id: number }).clone_id;
    expect(cloneId).toEqual(expect.any(Number));
    expect(await admin.vm(cloneName)).toMatchObject({ id: cloneId, vcpus: 1, memory: VM_MEMORY_MIB });
    const cloneDisks = await admin.vmDiskPaths(cloneId);
    expect(cloneDisks).toHaveLength(1);
    expect(cloneDisks).not.toEqual(sourceDisks);
    expect(await admin.vmDiskPaths(id)).toEqual(sourceDisks);
  });
});
