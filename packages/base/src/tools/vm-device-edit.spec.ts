import { describe, expect, it, vi } from 'vitest';
import { of, throwError } from 'rxjs';
import { Role } from '@/interfaces';
import type { MutatingTool, PlanStep, SystemHandle, ToolContext } from '@/catalog/tool';
import { vmDeviceAdd, vmDeviceDetach, vmDeviceUpdate } from '@/tools/index';

type Row = Record<string, unknown>;
type Answer = { value: unknown } | { fails: unknown };

const ISO = '/mnt/tank/isos/installer.iso';
const MAC = '00:a0:98:00:00:01';

/** Machine 4 as `vm_create` leaves it, and machine 5's disk. */
const cdrom: Row = { id: 7, vm: 4, order: 1000, attributes: { dtype: 'CDROM', path: ISO } };
const disk: Row = { id: 8, vm: 4, order: 1001, attributes: { dtype: 'DISK', type: 'AHCI', path: '/dev/zvol/tank/vms/builder-disk' } };
const nic: Row = { id: 9, vm: 4, order: 1002, attributes: { dtype: 'NIC', type: 'E1000', nic_attach: 'br0', mac: MAC } };
const elsewhere: Row = { id: 20, vm: 5, order: 1, attributes: { dtype: 'DISK', path: '/dev/zvol/tank/other+disk' } };
const all = [cdrom, disk, nic, elsewhere];

interface Options {
  /** Each `vm.device.query` takes the next listing, the last repeating. */
  devices?: Answer[];
  vms?: Answer;
  state?: string;
  datasets?: Row[];
  datasetsFail?: unknown;
  stat?: Answer;
  answer?: Answer;
}

function fake(options: Options = {}): { ctx: ToolContext; query: ReturnType<typeof vi.fn>; call: ReturnType<typeof vi.fn> } {
  const emit = (answer: Answer) => ('fails' in answer ? throwError(() => answer.fails) : of(answer.value));
  const listings = options.devices ?? [{ value: all }];
  let listed = 0;
  const datasets = options.datasets ?? [
    { id: 'tank/vms', type: 'FILESYSTEM' },
    { id: 'tank/vms/imported', type: 'VOLUME' },
    { id: 'tank/vms/builder-disk', type: 'VOLUME' },
    { id: 'tank/other disk', type: 'VOLUME' },
  ];
  const query = vi.fn((method: string, filters: unknown[][] = []) => {
    switch (method) {
      case 'vm.device.query': {
        const answer = listings[Math.min(listed, listings.length - 1)];
        listed += 1;
        return emit(answer);
      }
      case 'vm.query':
        return emit(
          options.vms ?? {
            value: [
              { id: 4, name: 'builder', status: { state: options.state ?? 'STOPPED' } },
              { id: 5, name: 'neighbour', status: { state: 'RUNNING' } },
            ],
          },
        );
      case 'pool.dataset.query':
        return 'datasetsFail' in options
          ? throwError(() => options.datasetsFail)
          : of(datasets.filter((row) => row['id'] === filters[0]?.[2]));
      case 'interface.query':
        return of([{ name: 'br0' }, { name: 'br1' }]);
      case 'pool.query':
        return of([{ name: 'tank', size: 1000 * 2 ** 30, free: 600 * 2 ** 30 }]);
      default:
        throw new Error(`unexpected read ${method}`);
    }
  });
  const call = vi.fn((method: string) => {
    if (method === 'filesystem.stat') return emit(options.stat ?? { value: { type: 'FILE' } });
    return emit(options.answer ?? { value: null });
  });
  const system = { name: 'nas', client: { api: { query, call } } } as unknown as SystemHandle;
  return { ctx: { system }, query, call };
}

const plan = (tool: MutatingTool, args: Row, options: Options = {}): Promise<PlanStep[]> =>
  Promise.resolve(tool.plan(fake(options).ctx, args));

const change = async (tool: MutatingTool, args: Row, options: Options = {}): Promise<PlanStep> =>
  (await plan(tool, args, options))[1];

const run = async (tool: MutatingTool, args: Row, options: Options = {}): Promise<Row> =>
  (await tool.execute(fake(options).ctx, args)) as Row;

const NEW_DISK = { vm: 4, kind: 'NEW_DISK', zvol_name: 'tank/vms/data', zvol_volsize: 10 * 2 ** 30 };
const EXISTING = { vm: 4, kind: 'EXISTING_DISK', zvol_name: 'tank/vms/imported' };
const NIC = { vm: 4, kind: 'NIC', nic_attach: 'br1' };
const CDROM = { vm: 4, kind: 'CDROM', iso_path: '/mnt/tank/isos/drivers.iso' };

const VM = 'the virtual machine "builder" (id 4)';

describe.each([
  ['vm_device_add', vmDeviceAdd],
  ['vm_device_update', vmDeviceUpdate],
  ['vm_device_detach', vmDeviceDetach],
])('%s', (name, tool) => {
  it('is a reversible, single-system mutating tool needing the full role', () => {
    expect(tool).toMatchObject({
      name,
      mutating: true,
      destructiveness: 'reversible',
      requiredRole: Role.Full,
      singleSystem: true,
    });
    expect(tool.resultGuidance).toBeDefined();
  });
});

describe('vm_device_add', () => {
  describe('normalizeArgs', () => {
    const normalize = (args: Row): unknown => vmDeviceAdd.normalizeArgs?.(args);

    it('spells out the defaults, drops what was not given, and reads its own result back the same', () => {
      const normal = normalize({ ...NIC, nic_mac: null, order: null, zvol_name: null, systems: 'nas' });
      expect(normal).toEqual({ ...NIC, nic_type: 'E1000' });
      expect(normalize(normal as Row)).toEqual(normal);
      expect(normalize(NEW_DISK)).toEqual({ ...NEW_DISK, disk_bus: 'AHCI' });
      expect(normalize({ ...EXISTING, order: 5 })).toEqual({ ...EXISTING, disk_bus: 'AHCI', order: 5 });
      expect(normalize(CDROM)).toEqual(CDROM);
    });

    it.each(['02-00-00-AA-BB-CC', '020000aabbcc', '02:00:00:AA:bb:cc'])('writes the MAC %s as libvirt reads it', (mac) => {
      expect(normalize({ ...NIC, nic_mac: mac })).toMatchObject({ nic_mac: '02:00:00:aa:bb:cc' });
    });

    it.each([
      [{ ...NIC, kind: 'DISPLAY' }, '"kind" is required and must be one of NEW_DISK, EXISTING_DISK, NIC, CDROM'],
      [{ vm: 4 }, '"kind" is required'],
      [{ ...NIC, vm: '4' }, '"vm" is required and must be a whole number'],
      [{ ...NIC, iso_path: ISO }, '"iso_path" is not accepted by this tool: beside "vm" and "order", kind NIC takes'],
      [{ ...EXISTING, zvol_volsize: 5 }, '"zvol_volsize" is not accepted'],
      [{ ...NIC, password: 'x' }, '"password" is not accepted'],
      [{ ...NIC, nic_attach: undefined }, '"nic_attach" is required'],
      [{ ...NIC, nic_mac: '00:a0' }, '"nic_mac" must be six two-digit hex bytes'],
      [{ ...NIC, nic_type: 'RTL' }, '"nic_type" must be one of'],
      [{ ...NEW_DISK, zvol_volsize: undefined }, '"zvol_volsize" is required'],
      [{ ...NEW_DISK, zvol_name: 'data' }, 'is not a zvol name under a parent'],
      [{ ...EXISTING, zvol_name: '/dev/zvol/tank/vms/imported' }, 'is not a zvol name under a parent'],
      [{ ...EXISTING, zvol_name: 'tank/ix-apps/x' }, 'inside a dataset TrueNAS keeps for itself'],
      [{ ...CDROM, iso_path: 'x.iso' }, '"iso_path" must be an absolute path'],
      [{ ...CDROM, order: 0 }, '"order" is required and must be a whole number'],
    ])('refuses %o', (args, message) => {
      expect(() => normalize(args)).toThrow(message);
    });
  });

  describe('plan', () => {
    it('lists the devices, then adds a disk on a new zvol without an order', async () => {
      const steps = await plan(vmDeviceAdd, NEW_DISK);
      expect(steps.map(({ method, kind }) => ({ method, kind }))).toEqual([
        { method: 'vm.device.query', kind: 'check' },
        { method: 'vm.device.create', kind: 'change' },
      ]);
      expect(steps[0].params).toEqual([[], {}]);
      expect(steps[1].params).toEqual([
        {
          vm: 4,
          attributes: {
            dtype: 'DISK',
            type: 'AHCI',
            create_zvol: true,
            zvol_name: 'tank/vms/data',
            zvol_volsize: 10 * 2 ** 30,
          },
        },
      ]);
      expect(steps[1].summary).toBe(`Add a new 10 GiB disk, zvol tank/vms/data, to ${VM}`);
      expect(steps[1].caution).toBeUndefined();
      expect(steps[1].description).toContain('against 644245094400 bytes (600 GiB) free on pool "tank"');
      expect(steps[1].description).toContain('the disk /dev/zvol/tank/vms/builder-disk (device id 8) already has that order');
    });

    it('attaches an existing zvol by its device path, and cautions that the machine can overwrite it', async () => {
      const step = await change(vmDeviceAdd, { ...EXISTING, disk_bus: 'VIRTIO', order: 1003 });
      expect(step.params).toEqual([
        { vm: 4, attributes: { dtype: 'DISK', type: 'VIRTIO', path: '/dev/zvol/tank/vms/imported' }, order: 1003 },
      ]);
      expect(step.summary).toBe(`Add the existing zvol tank/vms/imported as a disk to ${VM}`);
      expect(step.caution).toBe('The machine can overwrite everything on tank/vms/imported');
      expect(step.description).toContain('Whether an iSCSI extent');
      expect(step.description).toContain('It is sent with `order` 1003, which no other device of the machine has');
    });

    it('adds a NIC with the model and MAC asked for', async () => {
      const step = await change(vmDeviceAdd, { ...NIC, nic_type: 'VIRTIO', nic_mac: '02:00:00:AA:BB:CC' });
      expect(step.params).toEqual([
        { vm: 4, attributes: { dtype: 'NIC', type: 'VIRTIO', nic_attach: 'br1', mac: '02:00:00:aa:bb:cc' } },
      ]);
      expect(step.summary).toBe(`Add a NIC on br1 to ${VM}`);
    });

    it('adds a CD-ROM, saying what the stat read', async () => {
      const options = { devices: [{ value: [disk, nic] }] };
      const step = await change(vmDeviceAdd, CDROM, options);
      expect(step.params).toEqual([{ vm: 4, attributes: { dtype: 'CDROM', path: '/mnt/tank/isos/drivers.iso' } }]);
      expect(step.summary).toBe(`Add a CD-ROM with image /mnt/tank/isos/drivers.iso to ${VM}`);
      expect(step.description).toContain('read as `FILE`');
      expect(step.description).not.toContain('already has that order');
      const untyped = await change(vmDeviceAdd, CDROM, { stat: { value: {} } });
      expect(untyped.description).toContain('without stating its type');
    });

    it('says two devices already share the default order', async () => {
      const step = await change(vmDeviceAdd, NIC, { devices: [{ value: [nic, { ...nic, id: 10 }] }] });
      expect(step.description).toContain('(device id 9) and the NIC on br0 (device id 10) already have that order');
    });

    it('says whether the machine is running and that the change waits for its next start', async () => {
      const stopped = await change(vmDeviceAdd, NIC);
      expect(stopped.description).toContain('THIS TAKES EFFECT THE NEXT TIME THE MACHINE STARTS');
      expect(stopped.description).toContain('It read as `STOPPED`');
      const running = await change(vmDeviceAdd, NIC, { state: 'RUNNING' });
      expect(running.description).toContain('It read as `RUNNING`');
      expect(running.description).toContain('KEEPS ITS CURRENT DEVICES AS THEY ARE UNTIL IT IS STARTED AGAIN');
      expect(running.summary).toBe(`Add a NIC on br1 to ${VM}, from its next start`);
    });

    it('fails for a zvol another machine has, naming that machine, whatever its path spells for a space', async () => {
      await expect(plan(vmDeviceAdd, { ...EXISTING, zvol_name: 'tank/other disk' })).rejects.toThrow(
        'Zvol "tank/other disk" is already attached to the virtual machine "neighbour" (id 5), as device id 20',
      );
    });

    it('fails for a zvol the same machine has, or one on a device naming no machine', async () => {
      await expect(plan(vmDeviceAdd, { ...EXISTING, zvol_name: 'tank/vms/builder-disk' })).rejects.toThrow(
        `already attached to ${VM}, as device id 8`,
      );
      await expect(
        plan(vmDeviceAdd, EXISTING, {
          devices: [{ value: [{ attributes: { dtype: 'DISK', zvol_name: 'tank/vms/imported' } }] }],
        }),
      ).rejects.toThrow('already attached to a virtual machine whose id could not be read, as device id unknown');
    });

    it('fails for a new zvol whose name a device left behind still has', async () => {
      const stale = { id: 30, vm: 5, attributes: { dtype: 'DISK', path: '/dev/zvol/tank/vms/data' } };
      await expect(plan(vmDeviceAdd, NEW_DISK, { devices: [{ value: [stale] }] })).rejects.toThrow('"neighbour" (id 5)');
    });

    it.each([
      [{ id: 30, vm: 5, attributes: { dtype: 'DISK' } }],
      [{ id: 30, vm: 5, attributes: null }],
      [{ attributes: { dtype: 'RAW' } }],
    ])('fails where a device that could hold the zvol was not read: %o', async (row) => {
      await expect(plan(vmDeviceAdd, EXISTING, { devices: [{ value: [row] }] })).rejects.toThrow(
        'Whether zvol "tank/vms/imported" is attached already is not known',
      );
    });

    it('fails where the devices could not be listed', async () => {
      await expect(plan(vmDeviceAdd, EXISTING, { devices: [{ fails: new Error('timed out') }] })).rejects.toThrow(
        'could not be listed, so nothing is changed: timed out',
      );
    });

    it('fails for an existing zvol that is not there, is not a zvol or could not be read', async () => {
      await expect(plan(vmDeviceAdd, { ...EXISTING, zvol_name: 'tank/vms/gone' })).rejects.toThrow(
        'No zvol named "tank/vms/gone" exists',
      );
      const typed = (type: unknown) => plan(vmDeviceAdd, EXISTING, { datasets: [{ id: 'tank/vms/imported', type }] });
      await expect(typed('FILESYSTEM')).rejects.toThrow('is a FILESYSTEM, not a zvol');
      await expect(typed(undefined)).rejects.toThrow('has a type that could not be read');
      await expect(plan(vmDeviceAdd, EXISTING, { datasetsFail: new Error('denied') })).rejects.toThrow('denied');
    });

    it('fails for a new zvol whose name is taken, pointing to EXISTING_DISK', async () => {
      await expect(plan(vmDeviceAdd, { ...NEW_DISK, zvol_name: 'tank/vms/imported' })).rejects.toThrow(
        'already exists on this system. Kind EXISTING_DISK attaches',
      );
    });

    it('fails for an interface that is not listed and an image that does not stat', async () => {
      await expect(plan(vmDeviceAdd, { ...NIC, nic_attach: 'br9' })).rejects.toThrow('no network interface named "br9"');
      await expect(plan(vmDeviceAdd, CDROM, { stat: { fails: new Error('No such file') } })).rejects.toThrow(
        'No such file',
      );
    });

    it('fails for an image, MAC address or order the machine already has', async () => {
      await expect(plan(vmDeviceAdd, { ...CDROM, iso_path: ISO })).rejects.toThrow(`The machine already has "${ISO}"`);
      await expect(plan(vmDeviceAdd, { ...NIC, nic_mac: MAC.toUpperCase() })).rejects.toThrow(
        `already has a NIC with the MAC address ${MAC}`,
      );
      await expect(plan(vmDeviceAdd, { ...NIC, order: 1000 })).rejects.toThrow(
        `"order" 1000 is held by the CD-ROM with image ${ISO} (device id 7)`,
      );
    });

    it('fails for a machine the system does not list', async () => {
      await expect(plan(vmDeviceAdd, { ...NIC, vm: 6 })).rejects.toThrow('No libvirt-backed virtual machine has id 6');
    });
  });

  describe('execute', () => {
    it('sends the device and reports it as the call answered', async () => {
      const made = { id: 31, vm: 4, order: 1001, attributes: { dtype: 'DISK', type: 'AHCI', path: '/dev/zvol/tank/vms/data' } };
      const { ctx, call } = fake({ answer: { value: made } });
      const result = await vmDeviceAdd.execute(ctx, NEW_DISK);
      expect(call.mock.calls.map(([method]) => method)).toEqual(['vm.device.create']);
      expect(call.mock.calls[0][1]).toEqual((await change(vmDeviceAdd, NEW_DISK)).params);
      expect(result).toMatchObject({
        requested: { ...NEW_DISK, disk_bus: 'AHCI' },
        device_id: 31,
        device: { id: 31, vm: 4, dtype: 'DISK', attributes: { path: '/dev/zvol/tank/vms/data' } },
        confirmed: true,
      });
    });

    it('confirms each field that was sent, and not a MAC the system generated', async () => {
      const made = (attributes: Row, order = 3): Options => ({
        answer: { value: { id: 31, vm: 4, order, attributes: { dtype: 'NIC', type: 'E1000', nic_attach: 'br1', ...attributes } } },
      });
      const args = { ...NIC, nic_mac: '02:00:00:aa:bb:cc', order: 3 };
      expect(await run(vmDeviceAdd, args, made({ mac: '02:00:00:AA:BB:CC' }))).toMatchObject({ confirmed: true });
      expect(await run(vmDeviceAdd, args, made({ mac: MAC }))).toMatchObject({ confirmed: false });
      expect(await run(vmDeviceAdd, args, made({}))).toMatchObject({ confirmed: null });
      expect(await run(vmDeviceAdd, args, made({ mac: '02:00:00:aa:bb:cc' }, 4))).toMatchObject({ confirmed: false });
      expect(await run(vmDeviceAdd, NIC, made({ mac: MAC }))).toMatchObject({ confirmed: true });
    });

    it('confirms a CD-ROM by its image', async () => {
      const made = { value: { id: 31, vm: 4, order: 1000, attributes: { dtype: 'CDROM', path: ISO } } };
      expect(await run(vmDeviceAdd, CDROM, { answer: made })).toMatchObject({ confirmed: false });
    });

    it('reports an answer that is not a record as that', async () => {
      expect(await run(vmDeviceAdd, NIC)).toMatchObject({ device_id: null, device: null, confirmed: null });
    });

    it.each([
      ['another machine took the zvol since', { value: [{ ...elsewhere, attributes: { dtype: 'DISK', path: '/dev/zvol/tank/vms/imported' } }] }, 'already attached'],
      ['the devices cannot be listed', { fails: new Error('gone') }, 'could not be listed'],
    ])('sends nothing where %s', async (_why, listing, message) => {
      const { ctx, call } = fake({ devices: [listing] });
      await expect(vmDeviceAdd.execute(ctx, EXISTING)).rejects.toThrow(message);
      expect(call).not.toHaveBeenCalled();
    });

    it('fails where the call is refused', async () => {
      await expect(run(vmDeviceAdd, NIC, { answer: { fails: new Error('Not a valid choice.') } })).rejects.toThrow(
        'Not a valid choice.',
      );
    });
  });
});

describe('vm_device_update', () => {
  const SWAP = { id: 7, iso_path: '/mnt/tank/isos/drivers.iso' };
  const MOVE = { id: 9, nic_attach: 'br1' };

  it('normalizes to the id and what is changed, with nulls left out', () => {
    expect(vmDeviceUpdate.normalizeArgs?.({ ...SWAP, nic_attach: null, systems: 'nas' })).toEqual(SWAP);
    expect(vmDeviceUpdate.normalizeArgs?.({ id: 9, nic_type: 'VIRTIO', nic_mac: '02-00-00-AA-BB-CC' })).toEqual({
      id: 9,
      nic_type: 'VIRTIO',
      nic_mac: '02:00:00:aa:bb:cc',
    });
  });

  it.each([
    [{ id: 7 }, 'Name at least one of "iso_path"'],
    [{ ...SWAP, nic_attach: 'br1' }, 'one device is changed per call'],
    [{ ...SWAP, id: '7' }, '`vm_devices` reports for the device'],
    [{ id: 7, iso_path: '' }, '"iso_path" must be non-empty text'],
    [{ id: 7, order: 5 }, '"order" is not accepted'],
    [{ id: 8, zvol_name: 'tank/x' }, 'a disk is changed by detaching it and adding another'],
    [{ id: 9, nic_type: 'RTL' }, '"nic_type" must be one of'],
  ])('refuses %o', (args, message) => {
    expect(() => vmDeviceUpdate.normalizeArgs?.(args)).toThrow(message);
  });

  it('swaps an image, sending the path alone and naming the old and the new', async () => {
    const steps = await plan(vmDeviceUpdate, SWAP);
    expect(steps.map((step) => step.method)).toEqual(['vm.device.query', 'vm.device.update']);
    expect(steps[1].params).toEqual([7, { attributes: { path: '/mnt/tank/isos/drivers.iso' } }]);
    expect(steps[1].summary).toBe(
      `Change the image of the CD-ROM with image ${ISO} on ${VM} to /mnt/tank/isos/drivers.iso`,
    );
    expect(steps[1].description).toContain(`Change the CD-ROM with image ${ISO} (device id 7) of ${VM}.`);
    expect(steps[1].description).toContain(`\`path\`: ${ISO} → /mnt/tank/isos/drivers.iso.`);
    expect(steps[1].description).toContain('It read as `STOPPED`');
    expect(steps[1].description).not.toContain('IS ALSO THAT OF');
  });

  it('changes a NIC on a running machine from its next start', async () => {
    const step = await change(
      vmDeviceUpdate,
      { ...MOVE, nic_type: 'VIRTIO', nic_mac: '02:00:00:aa:bb:cc' },
      { state: 'RUNNING' },
    );
    expect(step.params).toEqual([9, { attributes: { nic_attach: 'br1', type: 'VIRTIO', mac: '02:00:00:aa:bb:cc' } }]);
    expect(step.summary).toBe(
      `Change the NIC on br0 on ${VM} to interface br1, model VIRTIO, MAC address 02:00:00:aa:bb:cc, from its next start`,
    );
    expect(step.description).toContain('`nic_attach`: br0 → br1. `type`: E1000 → VIRTIO.');
    expect(step.description).toContain('a DHCP reservation tied to the earlier one');
    expect(step.description).toContain('only with a virtio driver');
    expect(step.description).toContain('IT KEEPS ITS CURRENT DEVICES AS THEY ARE');
  });

  it('says a value already set or not readable is that', async () => {
    const bare = { ...nic, attributes: { dtype: 'NIC', type: 'E1000' } };
    const step = await change(vmDeviceUpdate, { ...MOVE, nic_type: 'E1000' }, { devices: [{ value: [bare] }] });
    expect(step.description).toContain('`nic_attach`: not set or not readable now; set to br1.');
    expect(step.description).toContain('`type`: already E1000, so unchanged.');
  });

  it('says a NIC trusting guest filters may be refused on a bridge', async () => {
    const trusting = { ...nic, attributes: { dtype: 'NIC', nic_attach: 'eno1', trust_guest_rx_filters: true } };
    const step = await change(vmDeviceUpdate, MOVE, { devices: [{ value: [trusting] }] });
    expect(step.description).toContain('trusts guest receive filters');
  });

  it('says a shared order may renumber the others', async () => {
    const step = await change(vmDeviceUpdate, MOVE, { devices: [{ value: [nic, { ...disk, order: 1002 }] }] });
    expect(step.description).toContain(
      'ITS `order`, 1002, IS ALSO THAT OF the disk /dev/zvol/tank/vms/builder-disk (device id 8)',
    );
  });

  it('still plans where the machine could not be read, saying so', async () => {
    const step = await change(vmDeviceUpdate, MOVE, { vms: { fails: new Error('closed') } });
    expect(step.description).toContain('whether it is running now is not established');
    expect(step.summary).toContain('(the system reported no name)');
  });

  it.each([
    [{ id: 8, iso_path: '/mnt/tank/x.iso' }, 'Device 8 is the disk /dev/zvol/tank/vms/builder-disk, not a CD-ROM'],
    [{ id: 7, nic_attach: 'br1' }, `Device 7 is the CD-ROM with image ${ISO}, not a NIC`],
    [{ id: 70, nic_attach: 'br1' }, 'No virtual machine device has id 70'],
    [{ id: 9, nic_attach: 'br9' }, 'no network interface named "br9"'],
  ])('fails the plan for %o', async (args, message) => {
    await expect(plan(vmDeviceUpdate, args)).rejects.toThrow(message);
  });

  it('fails for an image or MAC another device of the machine has, and not for its own', async () => {
    const second = { ...cdrom, id: 11, attributes: { dtype: 'CDROM', path: '/mnt/tank/isos/drivers.iso' } };
    await expect(plan(vmDeviceUpdate, SWAP, { devices: [{ value: [cdrom, second] }] })).rejects.toThrow('already has');
    const other = { ...nic, id: 12, attributes: { dtype: 'NIC', mac: '02:00:00:aa:bb:cc' } };
    await expect(
      plan(vmDeviceUpdate, { id: 9, nic_mac: '02:00:00:aa:bb:cc' }, { devices: [{ value: [nic, other] }] }),
    ).rejects.toThrow('already has a NIC');
    await expect(plan(vmDeviceUpdate, { id: 9, nic_mac: MAC })).resolves.toHaveLength(2);
  });

  it('reports the device before and as the update answered', async () => {
    const answered = { ...cdrom, attributes: { dtype: 'CDROM', path: SWAP.iso_path } };
    const { ctx, call } = fake({ answer: { value: answered } });
    const result = await vmDeviceUpdate.execute(ctx, SWAP);
    expect(call.mock.calls).toEqual([['vm.device.update', [7, { attributes: { path: SWAP.iso_path } }]]]);
    expect(result).toMatchObject({
      device_id: 7,
      requested: { iso_path: SWAP.iso_path },
      previous: { id: 7, attributes: { path: ISO } },
      device: { id: 7, attributes: { path: SWAP.iso_path } },
      confirmed: true,
    });
  });

  it('confirms a MAC in any case, and says where the answer holds something else or nothing', async () => {
    const args = { id: 9, nic_mac: '02:00:00:aa:bb:cc' };
    const answered = (mac: string): Options => ({ answer: { value: { ...nic, attributes: { dtype: 'NIC', mac } } } });
    expect(await run(vmDeviceUpdate, args, answered('02:00:00:AA:BB:CC'))).toMatchObject({ confirmed: true });
    expect(await run(vmDeviceUpdate, args, answered(MAC))).toMatchObject({ confirmed: false });
    expect(await run(vmDeviceUpdate, args)).toMatchObject({ device: null, confirmed: null });
  });

  it('sends nothing where the id now names another kind of device', async () => {
    const { ctx, call } = fake({ devices: [{ value: [{ ...disk, id: 7 }] }] });
    await expect(vmDeviceUpdate.execute(ctx, SWAP)).rejects.toThrow('not a CD-ROM');
    expect(call).not.toHaveBeenCalled();
  });
});

describe('vm_device_detach', () => {
  it.each(['zvol', 'raw_file', 'force', 'delete_zvol'])('refuses %s by name, saying nothing is deleted', (key) => {
    expect(() => vmDeviceDetach.normalizeArgs?.({ id: 8, [key]: true })).toThrow(
      `"${key}" is not accepted by this tool: this tool only detaches a device and never deletes what backs it`,
    );
  });

  it('takes the id alone', () => {
    expect(vmDeviceDetach.normalizeArgs?.({ id: 8, systems: 'nas', confirmation_token: 't' })).toEqual({ id: 8 });
    expect(() => vmDeviceDetach.normalizeArgs?.({})).toThrow('`vm_devices` reports for the device');
  });

  it('detaches a disk with every deleting option false, naming the zvol left behind', async () => {
    const steps = await plan(vmDeviceDetach, { id: 8 });
    expect(steps.map((step) => step.method)).toEqual(['vm.device.query', 'vm.device.delete']);
    expect(steps[1]).toMatchObject({
      params: [8, { zvol: false, raw_file: false, force: false }],
      summary: `Detach the disk /dev/zvol/tank/vms/builder-disk from ${VM}`,
      caution: 'The machine loses this disk; its data stays in zvol tank/vms/builder-disk',
      kind: 'change',
    });
    expect(steps[1].description).toContain('The zvol "tank/vms/builder-disk" STAYS');
    expect(steps[1].description).toContain('NO STORAGE IS DELETED');
  });

  it('ejects a CD-ROM, naming the file left behind, with no caution', async () => {
    const step = await change(vmDeviceDetach, { id: 7 });
    expect(step.description).toContain(`This ejects the image. The file ${ISO} STAYS`);
    expect(step.caution).toBeUndefined();
  });

  it("detaches a NIC, naming the MAC that keeps its address, or that it couldn't be read", async () => {
    expect((await change(vmDeviceDetach, { id: 9 })).description).toContain(`\`nic_mac\` ${MAC} to keep its address`);
    const bare = { ...nic, attributes: { dtype: 'NIC' } };
    expect((await change(vmDeviceDetach, { id: 9 }, { devices: [{ value: [bare] }] })).description).toContain(
      'a MAC address of its own',
    );
  });

  it('says a disk that is a file cannot be attached again from here', async () => {
    const raw = { ...disk, attributes: { dtype: 'RAW', path: '/mnt/tank/vms/disk.img' } };
    const step = await change(vmDeviceDetach, { id: 8 }, { devices: [{ value: [raw] }] });
    expect(step.description).toContain('The file /mnt/tank/vms/disk.img STAYS');
    expect(step.description).toContain('NOTHING IN THIS CATALOG ATTACHES A DISK THAT IS A FILE AGAIN');
    expect(step.caution).toContain('its data stays in /mnt/tank/vms/disk.img');
  });

  it.each(['DISK', 'CDROM'])('says what backs a %s could not be read', async (dtype) => {
    const step = await change(vmDeviceDetach, { id: 8 }, { devices: [{ value: [{ ...disk, attributes: { dtype } }] }] });
    expect(step.description).toContain('WHAT BACKS IT COULD NOT BE READ');
  });

  it.each(['RUNNING', 'SUSPENDED'])('fails the plan for a %s machine, pointing to vm_stop', async (state) => {
    await expect(plan(vmDeviceDetach, { id: 8 }, { state })).rejects.toThrow(
      `${VM} is ${state}, and TrueNAS detaches a device only from a stopped machine. Stop it with \`vm_stop\` first.`,
    );
  });

  it('plans where the state could not be read, saying the call may be refused', async () => {
    const step = await change(vmDeviceDetach, { id: 8 }, { vms: { value: [] } });
    expect(step.description).toContain('WHETHER THE MACHINE IS STOPPED COULD NOT BE READ');
  });

  it.each(['DISPLAY', 'PCI', 'USB', 'ISCSI_DISK'])('refuses a %s device', async (dtype) => {
    const devices = [{ value: [{ id: 8, vm: 4, attributes: { dtype } }] }];
    await expect(plan(vmDeviceDetach, { id: 8 }, { devices })).rejects.toThrow('detaches only disks, CD-ROMs and NICs');
  });

  it('reports the device as it was, what stays, and that it is gone', async () => {
    const { ctx, call } = fake({ devices: [{ value: all }, { value: [cdrom, nic] }], answer: { value: true } });
    const result = await vmDeviceDetach.execute(ctx, { id: 8 });
    expect(call.mock.calls).toEqual([['vm.device.delete', [8, { zvol: false, raw_file: false, force: false }]]]);
    expect(result).toMatchObject({
      device_id: 8,
      vm_id: 4,
      detached: { id: 8, dtype: 'DISK' },
      left_in_place: '/dev/zvol/tank/vms/builder-disk',
      call_result: true,
      still_listed: false,
      after_read_error: null,
    });
  });

  it('reports a device still listed, a failed listing after it, and nothing left for a NIC', async () => {
    expect(await run(vmDeviceDetach, { id: 9 })).toMatchObject({
      left_in_place: null,
      call_result: null,
      still_listed: true,
    });
    const failing = { devices: [{ value: all }, { fails: new Error('gone') }], answer: { value: true } };
    expect(await run(vmDeviceDetach, { id: 8 }, failing)).toMatchObject({
      still_listed: null,
      after_read_error: 'gone',
    });
  });

  it('fails where the middleware refuses, as for a machine started since', async () => {
    const refused = { answer: { fails: new Error('Please stop/resume associated VM') } };
    await expect(run(vmDeviceDetach, { id: 8 }, refused)).rejects.toThrow('Please stop/resume');
  });
});
