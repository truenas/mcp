import { beforeAll, expect, it } from 'vitest';
import { SMALL_VOLSIZE, VM_MEMORY_MIB } from './admin-vm';
import { e2eName, e2eVmName, useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';

/**
 * Tier 4, a create journey (journey.ts): vm_create planned, confirmed and
 * read back off a real TrueNAS through vms_list, vm_devices and the suite's
 * own client. The machine has one vCPU, 256 MiB, a disk on a new 16 MiB zvol
 * under a dataset the spec makes in the test pool, and a NIC on the system's
 * interface whose name sorts first; it is left stopped and has nothing to boot. It
 * needs `virtualization`, as pairings.ts has it for every VM tool: whether
 * the middleware defines a VM on a system without it is not established.
 * It names no CPU mode, and the one TrueNAS gives it is not asserted, since
 * that default may change; a second machine names HOST-PASSTHROUGH.
 * Teardown deletes each machine with its zvol, then the dataset.
 */

needs('virtualization', 'pool').describe('vm_create on a real TrueNAS system', () => {
  const journey = useJourney();
  const dataset = `${journey.pool}/${e2eName('vmcr')}`;
  const name = e2eVmName('vmcr');
  const zvol = `${dataset}/disk`;
  const hostCpuName = e2eVmName('vmcrcpu');
  journey.created({
    what: `dataset ${dataset}`,
    remove: (admin) => admin.destroyDataset(dataset),
    exists: (admin) => admin.datasetExists(dataset),
  });
  for (const vm of [name, hostCpuName]) {
    journey.created({
      what: `VM ${vm}`,
      remove: (admin) => admin.deleteVm(vm),
      exists: async (admin) => (await admin.vm(vm)) !== null,
    });
  }

  beforeAll(async () => {
    await journey.admin().createDataset(dataset);
  }, 60_000);

  it('plans without creating, then creates the stopped machine, disk and NIC the plan named', async () => {
    const admin = journey.admin();
    const nic = await admin.nicInterface();
    const { value } = await journey.actThenRead({
      tool: 'vm_create',
      args: { name, vcpus: 1, memory: VM_MEMORY_MIB, zvol_name: zvol, zvol_volsize: SMALL_VOLSIZE, nic_attach: nic },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Create the virtual machine "${name}" on the \`vm\` stack: `);
        expect(plan).toContain(`\`memory\` ${VM_MEMORY_MIB}, sent as given`);
        expect(plan).toContain("No `cpu_mode` is sent, so TrueNAS's default applies");
        expect(plan).toContain('Caution: The guest gets a basic generic CPU');
        expect(plan).toContain('`autostart` IS SENT AS false');
        expect(plan).toContain(`- [${SYSTEM}] Add a disk on a NEW zvol "${zvol}", which this call creates`);
        expect(plan).toContain(`- [${SYSTEM}] Add a network interface attached to host interface "${nic}"`);
        expect(await admin.vm(name)).toBeNull();
        expect(await admin.datasetExists(zvol)).toBe(false);
      },
      reads: {
        name,
        source: 'vm',
        state: 'STOPPED',
        vcpus: 1,
        memory_bytes: VM_MEMORY_MIB * 1024 * 1024,
        autostart: false,
      },
    });

    expect(value).toMatchObject({ vm_name: name, autostart: false, failed_devices: [], complete: true });
    const id = (value as { vm_id: number }).vm_id;
    expect(id).toEqual(expect.any(Number));

    const { devices } = (await journey.read('vm_devices', {})) as {
      devices: {
        vm: number | null;
        dtype: string | null;
        order: number | null;
        attributes: Record<string, unknown> | null;
      }[];
    };
    const own = devices.filter((device) => device.vm === id);
    expect(own).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          dtype: 'DISK',
          order: 1001,
          attributes: expect.objectContaining({ path: `/dev/zvol/${zvol}`, type: 'AHCI' }),
        }),
        expect.objectContaining({
          dtype: 'NIC',
          order: 1002,
          attributes: expect.objectContaining({ nic_attach: nic, type: 'E1000' }),
        }),
      ]),
    );
    expect(own).toHaveLength(2);

    expect(await admin.vm(name)).toMatchObject({ id, vcpus: 1, memory: VM_MEMORY_MIB, autostart: false });
    expect(await admin.datasetType(zvol)).toBe('VOLUME');
    expect(await admin.vmDiskPaths(id)).toEqual([`/dev/zvol/${zvol}`]);
  });

  it('creates a machine with the HOST-PASSTHROUGH it was given', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'vm_create',
      args: {
        name: hostCpuName,
        vcpus: 1,
        cpu_mode: 'HOST-PASSTHROUGH',
        memory: VM_MEMORY_MIB,
        zvol_name: `${dataset}/hostcpu`,
        zvol_volsize: SMALL_VOLSIZE,
        nic_attach: await admin.nicInterface(),
      },
      planned: async (plan) => {
        expect(plan).toContain("`cpu_mode` HOST-PASSTHROUGH. The guest sees this system's own CPU");
        expect(plan).not.toContain('Caution:');
        expect(await admin.vm(hostCpuName)).toBeNull();
      },
      reads: { name: hostCpuName, cpu_mode: 'HOST-PASSTHROUGH', cpu_model: null, cpu_model_reported: true },
    });
    expect(value).toMatchObject({ vm_name: hostCpuName, failed_devices: [], complete: true });
    expect(await admin.vm(hostCpuName)).toMatchObject({ cpuMode: 'HOST-PASSTHROUGH', cpuModel: null });
  });
});
