import { describe, expect, it, vi } from 'vitest';
import { of, throwError } from 'rxjs';
import { Role } from '@/interfaces';
import { PlanStep, SystemHandle, ToolContext } from '@/catalog/tool';
import { vmDeviceOrderSet } from '@/tools/index';

/** Devices as `vm.device.query` answers: a machine as `vm_create` leaves it, and another machine's disk. */
const cdrom = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 7,
  vm: 4,
  order: 1000,
  attributes: { dtype: 'CDROM', path: '/mnt/tank/isos/installer.iso' },
  ...extra,
});
const disk = { id: 8, vm: 4, order: 1001, attributes: { dtype: 'DISK', path: '/dev/zvol/tank/vms/builder-disk' } };
const nic = { id: 9, vm: 4, order: 1002, attributes: { dtype: 'NIC', nic_attach: 'br0', mac: '00:a0:98:00:00:01' } };
const elsewhere = { id: 20, vm: 5, order: 1, attributes: { dtype: 'DISK', path: '/dev/zvol/tank/other' } };

const vmRow = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 4,
  name: 'builder',
  status: { state: 'STOPPED' },
  ...extra,
});

type Read = { rows: unknown } | { fails: unknown };

interface Options {
  devices?: Read[];
  vms?: Read;
  answer?: unknown;
  callFails?: unknown;
}

/** Each `vm.device.query` takes the next listing in `devices`, the last repeating. */
function system(options: Options = {}): { ctx: ToolContext; query: ReturnType<typeof vi.fn>; call: ReturnType<typeof vi.fn> } {
  const listings = options.devices ?? [{ rows: [cdrom(), disk, nic, elsewhere] }];
  let listed = 0;
  const answer = (read: Read): unknown => ('fails' in read ? throwError(() => read.fails) : of(read.rows));
  const query = vi.fn((method: string) => {
    if (method === 'vm.query') return answer(options.vms ?? { rows: [vmRow()] });
    const read = listings[Math.min(listed, listings.length - 1)];
    listed++;
    return answer(read);
  });
  const call = vi.fn(() =>
    'callFails' in options
      ? throwError(() => options.callFails)
      : of('answer' in options ? options.answer : cdrom({ order: 1003 })),
  );
  const handle = { name: 'nas', client: { api: { query, call } } } as unknown as SystemHandle;
  return { ctx: { system: handle }, query, call };
}

const plan = async (args: Record<string, unknown>, options: Options = {}): Promise<PlanStep[]> =>
  vmDeviceOrderSet.plan(system(options).ctx, args);

const planText = async (args: Record<string, unknown>, options: Options = {}): Promise<string> =>
  (await plan(args, options))[1].description;

describe('vm_device_order_set', () => {
  it('is a reversible, single-system mutating tool needing the full role', () => {
    expect(vmDeviceOrderSet).toMatchObject({
      name: 'vm_device_order_set',
      mutating: true,
      destructiveness: 'reversible',
      requiredRole: Role.Full,
      singleSystem: true,
    });
  });

  it('takes the device id and the order, both required', () => {
    const schema = vmDeviceOrderSet.inputSchema as { properties: Record<string, unknown>; required: string[] };
    expect(Object.keys(schema.properties)).toEqual(['id', 'order']);
    expect(schema.required).toEqual(['id', 'order']);
  });

  it('says the machine is not restarted and nothing is detached', () => {
    expect(vmDeviceOrderSet.description).toContain('THE MACHINE IS NOT STARTED, STOPPED OR RESTARTED');
    expect(vmDeviceOrderSet.description).toContain('nothing is attached, detached or deleted');
    expect(vmDeviceOrderSet.description).toContain('TRUENAS MAY RENUMBER THE OTHERS');
    expect(vmDeviceOrderSet.description).not.toContain('no other setting changes');
  });

  describe('normalizeArgs', () => {
    it('keeps the id and order alone', () => {
      expect(vmDeviceOrderSet.normalizeArgs?.({ order: 1003, id: 7, systems: 'nas', confirmation_token: 't' })).toEqual(
        { id: 7, order: 1003 },
      );
    });

    it.each(['vm', 'attributes', 'dtype', 'path'])('refuses %s by name rather than dropping it', (key) => {
      expect(() => vmDeviceOrderSet.normalizeArgs?.({ id: 7, order: 1, [key]: 1 })).toThrow(
        `"${key}" is not accepted by this tool`,
      );
    });

    it.each([undefined, 0, 1.5, '1003', null])('refuses an order it cannot send: %o', (order) => {
      expect(() => vmDeviceOrderSet.normalizeArgs?.({ id: 7, order })).toThrow('"order" is required');
    });

    it('refuses an id that is not a whole number, naming where device ids come from', () => {
      expect(() => vmDeviceOrderSet.normalizeArgs?.({ id: '7', order: 1 })).toThrow('`vm_devices` reports for the device');
    });
  });

  describe('plan', () => {
    it('names the listing, then the update sending the order alone', async () => {
      const steps = await plan({ id: 7, order: 1003 });
      expect(steps.map((step) => step.method)).toEqual(['vm.device.query', 'vm.device.update']);
      expect(steps[0]).toMatchObject({ params: [[], {}], kind: 'check' });
      expect(steps[1]).toMatchObject({
        params: [7, { order: 1003 }],
        kind: 'change',
        summary:
          'Set the boot order of the CD-ROM with image /mnt/tank/isos/installer.iso on the virtual machine "builder" (id 4) to 1003',
      });
    });

    it('names the device by kind, path and id, its order now and requested', async () => {
      const text = await planText({ id: 7, order: 1003 });
      expect(text).toContain(
        'Change the boot order of the CD-ROM with image /mnt/tank/isos/installer.iso (device id 7), a CDROM of the virtual machine "builder" (id 4).',
      );
      expect(text).toContain('Its `order` goes from 1000 to 1003.');
      expect(text).toContain('the device stays attached, nothing is deleted');
    });

    it("states the machine's whole resulting sequence and none of another machine's devices", async () => {
      const text = await planText({ id: 7, order: 1003 });
      expect(text).toContain(
        '1. DISK, the disk /dev/zvol/tank/vms/builder-disk (device id 8), order 1001; ' +
          '2. NIC, the NIC on br0 (device id 9), order 1002; ' +
          '3. CDROM, the CD-ROM with image /mnt/tank/isos/installer.iso (device id 7), order 1003 ← this change.',
      );
      expect(text).not.toContain('/dev/zvol/tank/other');
      expect(text).not.toContain('share an order');
    });

    it('says which of two other devices sharing an order goes first is not established', async () => {
      const text = await planText({ id: 7, order: 1003 }, { devices: [{ rows: [cdrom(), disk, { ...nic, order: 1001 }] }] });
      expect(text).toContain('Two or more devices share an order');
      expect(text).not.toContain('RENUMBER');
    });

    it('names a device that has the requested order, and says the others may be renumbered', async () => {
      const step = (await plan({ id: 7, order: 1001 }))[1];
      expect(step.params).toEqual([7, { order: 1001 }]);
      expect(step.description).toContain(
        'ORDER 1001 IS ALREADY THAT OF the disk /dev/zvol/tank/vms/builder-disk (device id 8), SO TRUENAS MAY RENUMBER',
      );
      expect(step.description).toContain('BEFORE ANY RENUMBERING');
      expect(step.description).not.toContain('AFTER THIS CHANGE');
      expect(step.caution).toBe(
        "TrueNAS may renumber the machine's other devices: the disk /dev/zvol/tank/vms/builder-disk already has order 1001",
      );
    });

    it('names every device that has the requested order', async () => {
      const rows = [cdrom(), disk, { ...nic, order: 1001 }];
      const step = (await plan({ id: 7, order: 1001 }, { devices: [{ rows }] }))[1];
      expect(step.description).toContain('builder-disk (device id 8) and the NIC on br0 (device id 9), SO TRUENAS');
      expect(step.caution).toContain('builder-disk and the NIC on br0 already have order 1001');
    });

    it('says so too where the order is the one the device already has', async () => {
      const text = await planText({ id: 7, order: 1000 }, { devices: [{ rows: [cdrom(), { ...disk, order: 1000 }] }] });
      expect(text).toContain('so it is sent unchanged');
      expect(text).toContain('ORDER 1000 IS ALREADY THAT OF the disk');
    });

    it("cautions of nothing where only another machine's device has the order", async () => {
      const step = (await plan({ id: 7, order: 1 }))[1];
      expect(step.caution).toBeUndefined();
      expect(step.description).not.toMatch(/renumber/i);
    });

    it('says a collision is not established where another order could not be read', async () => {
      const step = (await plan({ id: 7, order: 1003 }, { devices: [{ rows: [cdrom(), { ...disk, order: null }] }] }))[1];
      expect(step.description).toContain('whether another device already has order 1003 is NOT established');
      expect(step.caution).toBe('Whether another device of the machine already has order 1003 is not established');
    });

    it('lists a device whose order or kind is unreadable, last', async () => {
      const odd = { id: 10, vm: 4, order: 'x', attributes: null };
      const usb = { id: 11, vm: 4, order: 5, attributes: { dtype: 'USB', device: 'usb_0_1' } };
      const rawDisk = { id: 12, vm: 4, order: 6, attributes: { dtype: 'RAW' } };
      const text = await planText({ id: 7, order: 1003 }, { devices: [{ rows: [cdrom(), odd, usb, rawDisk] }] });
      expect(text).toContain('1. USB, a USB device (device id 11), order 5;');
      expect(text).toContain('2. RAW, a RAW device whose path could not be read (device id 12), order 6;');
      expect(text).toContain('4. unknown kind, a device whose kind could not be read (device id 10), order unreadable.');
    });

    it('says a stopped machine boots the new order at its next start', async () => {
      const text = await planText({ id: 7, order: 1003 });
      expect(text).toContain('THE NEW ORDER TAKES EFFECT THE NEXT TIME THE MACHINE STARTS');
      expect(text).toContain('It read as `STOPPED`');
    });

    it('says a running machine keeps its sequence until it is started again', async () => {
      const text = await planText({ id: 7, order: 1003 }, { vms: { rows: [vmRow({ status: { state: 'RUNNING' } })] } });
      expect(text).toContain('It read as `RUNNING`');
      expect(text).toContain('IT KEEPS ITS CURRENT BOOT SEQUENCE UNTIL IT IS STARTED AGAIN');
    });

    it('names no machine and no state where the machine could not be read, and still plans', async () => {
      const text = await planText({ id: 7, order: 1003 }, { vms: { fails: new Error('socket closed') } });
      expect(text).toContain('the virtual machine (the system reported no name) (id 4)');
      expect(text).toContain('whether it is running now is not established');
    });

    it('names no machine where the read listed a different one', async () => {
      const text = await planText({ id: 7, order: 1003 }, { vms: { rows: [vmRow({ id: 6 })] } });
      expect(text).toContain('(the system reported no name) (id 4)');
    });

    it('says an order already at the value is sent unchanged', async () => {
      expect(await planText({ id: 7, order: 1000 })).toContain('already 1000, so it is sent unchanged');
    });

    it('says an unreadable current order is that', async () => {
      const text = await planText({ id: 7, order: 1003 }, { devices: [{ rows: [cdrom({ order: null }), disk] }] });
      expect(text).toContain('could not be read now; it is set to 1003');
    });

    it('describes a NIC with no interface, a CD-ROM with no image and a disk with no path', async () => {
      const bare = [
        cdrom({ attributes: { dtype: 'CDROM' } }),
        { id: 8, vm: 4, order: 1001, attributes: { dtype: 'DISK' } },
        { id: 9, vm: 4, order: 1002, attributes: { dtype: 'NIC' } },
      ];
      const text = await planText({ id: 9, order: 999 }, { devices: [{ rows: bare }] });
      expect(text).toContain('a NIC (device id 9)');
      expect(text).toContain('a CD-ROM whose image could not be read (device id 7)');
      expect(text).toContain('a DISK device whose path could not be read (device id 8)');
    });

    it('fails for a device id the system does not list', async () => {
      await expect(plan({ id: 70, order: 1003 })).rejects.toThrow('No virtual machine device has id 70');
    });

    it('fails where the devices could not be listed', async () => {
      await expect(plan({ id: 7, order: 1003 }, { devices: [{ fails: new Error('timed out') }] })).rejects.toThrow(
        'could not be listed, so nothing is changed: timed out',
      );
    });

    it('fails where the answer is not a list', async () => {
      await expect(plan({ id: 7, order: 1003 }, { devices: [{ rows: 3 }] })).rejects.toThrow(
        'something other than a list of devices',
      );
    });

    it('fails for a device that names no machine', async () => {
      await expect(plan({ id: 7, order: 1003 }, { devices: [{ rows: [cdrom({ vm: null })] }] })).rejects.toThrow(
        'names no virtual machine',
      );
    });

    it('names a device of unread kind in the sentence', async () => {
      const text = await planText({ id: 7, order: 3 }, { devices: [{ rows: [cdrom({ attributes: null })] }] });
      expect(text).toContain('a device of unread kind of the virtual machine');
    });
  });

  describe('execute', () => {
    it('sends the order alone and reports the device as answered and the resulting sequence', async () => {
      const after = [cdrom({ order: 1003 }), disk, nic, elsewhere];
      const { ctx, call } = system({ devices: [{ rows: [cdrom(), disk, nic, elsewhere] }, { rows: after }] });
      const result = (await vmDeviceOrderSet.execute(ctx, { id: 7, order: 1003 })) as Record<string, unknown>;
      expect(call).toHaveBeenCalledWith('vm.device.update', [7, { order: 1003 }]);
      expect(result).toMatchObject({
        device_id: 7,
        requested: { order: 1003 },
        lookup: 'FOUND',
        lookup_error: null,
        previous_order: 1000,
        device: { id: 7, vm: 4, order: 1003, dtype: 'CDROM', attributes: { path: '/mnt/tank/isos/installer.iso' } },
        confirmed: true,
        sequence_read_error: null,
      });
      expect((result['boot_sequence'] as { id: number }[]).map((device) => device.id)).toEqual([8, 9, 7]);
    });

    it('reports the new order of another device the system renumbered', async () => {
      const after = [cdrom({ order: 1001 }), { ...disk, order: 1002 }, { ...nic, order: 1003 }, elsewhere];
      const { ctx } = system({
        devices: [{ rows: [cdrom(), disk, nic, elsewhere] }, { rows: after }],
        answer: cdrom({ order: 1001 }),
      });
      const result = (await vmDeviceOrderSet.execute(ctx, { id: 7, order: 1001 })) as Record<string, unknown>;
      expect(result['confirmed']).toBe(true);
      expect((result['boot_sequence'] as { id: number; order: number }[]).map(({ id, order }) => [id, order])).toEqual([
        [7, 1001],
        [8, 1002],
        [9, 1003],
      ]);
    });

    it('reports confirmed false where the answer holds another order', async () => {
      const { ctx } = system({ answer: cdrom() });
      const result = (await vmDeviceOrderSet.execute(ctx, { id: 7, order: 1003 })) as Record<string, unknown>;
      expect(result['confirmed']).toBe(false);
    });

    it('sends the change where the listing before it failed, and reads the sequence after', async () => {
      const { ctx, call } = system({ devices: [{ fails: new Error('socket closed') }, { rows: [cdrom({ order: 1003 })] }] });
      const result = (await vmDeviceOrderSet.execute(ctx, { id: 7, order: 1003 })) as Record<string, unknown>;
      expect(call).toHaveBeenCalled();
      expect(result).toMatchObject({ lookup: 'UNREADABLE', lookup_error: 'socket closed', previous_order: null });
      expect(result['boot_sequence']).toHaveLength(1);
    });

    it('reports NOT_FOUND where the listing before had no such device', async () => {
      const { ctx } = system({ devices: [{ rows: [disk] }] });
      const result = (await vmDeviceOrderSet.execute(ctx, { id: 7, order: 1003 })) as Record<string, unknown>;
      expect(result).toMatchObject({ lookup: 'NOT_FOUND', previous_order: null });
    });

    it('reports a failed listing after the call without failing it', async () => {
      const { ctx } = system({ devices: [{ rows: [cdrom()] }, { fails: new Error('gone') }] });
      const result = (await vmDeviceOrderSet.execute(ctx, { id: 7, order: 1003 })) as Record<string, unknown>;
      expect(result).toMatchObject({ confirmed: true, boot_sequence: null, sequence_read_error: 'gone' });
    });

    it('takes the machine from the listing before where the answer is not a record', async () => {
      const { ctx } = system({ answer: true });
      const result = (await vmDeviceOrderSet.execute(ctx, { id: 7, order: 1003 })) as Record<string, unknown>;
      expect(result).toMatchObject({ device: null, confirmed: null });
      expect(result['boot_sequence']).toHaveLength(3);
    });

    it('reports no sequence where no machine could be read off either side', async () => {
      const { ctx } = system({ devices: [{ rows: [] }], answer: null });
      const result = (await vmDeviceOrderSet.execute(ctx, { id: 7, order: 1003 })) as Record<string, unknown>;
      expect(result).toMatchObject({ device: null, boot_sequence: null, sequence_read_error: null });
    });

    it('fails where the update itself is rejected', async () => {
      const { ctx } = system({ callFails: new Error('Path does not exist') });
      await expect(vmDeviceOrderSet.execute(ctx, { id: 7, order: 1003 })).rejects.toThrow('Path does not exist');
    });
  });
});
