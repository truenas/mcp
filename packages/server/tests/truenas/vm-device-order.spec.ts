import { expect, it } from 'vitest';
import { useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';
import { useMachine } from './vm-fixture';

/**
 * Tier 4, an update journey (journey.ts): vm_device_order_set planned,
 * confirmed and read back off a real TrueNAS through vm_devices and the
 * suite's own client, on a stopped machine the spec makes (vm-fixture.ts).
 * It raises the `order` of the machine's one disk by five; the disk stays
 * attached. Teardown deletes the machine with its zvol, then its dataset.
 */

needs('virtualization', 'pool').describe('vm_device_order_set on a real TrueNAS system', () => {
  const journey = useJourney();
  const machine = useMachine(journey, 'vmorder');

  it('plans without changing, then sets the order the plan named and keeps the device', async () => {
    const admin = journey.admin();
    const vm = machine.id();
    const before = await admin.vmDevices(vm);
    const disk = before.find((device) => device.dtype === 'DISK');
    if (disk?.order == null || disk.path === null) {
      throw new Error(`the machine's disk has no readable order or path: ${JSON.stringify(before)}`);
    }
    const order = disk.order + 5;
    const { value } = await journey.actThenRead({
      tool: 'vm_device_order_set',
      args: { id: disk.id, order },
      planned: async (plan) => {
        expect(plan).toContain(
          `- [${SYSTEM}] Set the boot order of the disk ${disk.path} on the virtual machine "${machine.name}" ` +
            `(id ${vm}) to ${order}`,
        );
        expect(plan).toContain(`the disk ${disk.path} (device id ${disk.id}), a DISK of`);
        expect(plan).toContain(`Its \`order\` goes from ${disk.order} to ${order}.`);
        expect(plan).toContain('It read as `STOPPED` when this plan was made');
        expect(await admin.vmDevices(vm)).toEqual(before);
      },
      reads: { id: disk.id, order, dtype: 'DISK' },
    });

    expect(value).toMatchObject({
      device_id: disk.id,
      lookup: 'FOUND',
      previous_order: disk.order,
      device: { id: disk.id, vm, order, dtype: 'DISK' },
      confirmed: true,
    });
    expect(await admin.vmDevices(vm)).toEqual(
      before.map((device) => (device.id === disk.id ? { ...device, order } : device)),
    );
  });
});
