import { beforeAll, expect, it } from 'vitest';
import { SMALL_VOLSIZE } from './admin-vm';
import { useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';
import { useMachine } from './vm-fixture';

/**
 * Tier 4, update journeys (journey.ts) in order on one stopped machine the
 * spec makes (vm-fixture.ts): vm_device_add, vm_device_update and
 * vm_device_detach planned, confirmed and read back off a real TrueNAS through
 * vm_devices and the suite's own client. A disk on a new zvol is added,
 * detached and attached again, its zvol there throughout; a CD-ROM is added,
 * its image swapped and ejected; a NIC is added and its card and MAC address
 * changed. The two images are raw exports of an empty zvol, since the suite's
 * client cannot upload a file and nothing boots them. Teardown deletes the
 * machine with its zvols, then its dataset.
 */

const MAC = '02:00:00:aa:bb:cc';

needs('virtualization', 'pool').describe('the VM device tools on a real TrueNAS system', () => {
  const journey = useJourney();
  const machine = useMachine(journey, 'vmdev');
  const zvol = `${machine.dataset}/second`;
  const zvolPath = `/dev/zvol/${zvol}`;
  const first = `/mnt/${machine.dataset}/first.raw`;
  const second = `/mnt/${machine.dataset}/second.raw`;

  beforeAll(async () => {
    const admin = journey.admin();
    const source = `${machine.dataset}/source`;
    await admin.createVolume(source, SMALL_VOLSIZE);
    await admin.convertDisk(`/dev/zvol/${source}`, first);
    await admin.convertDisk(`/dev/zvol/${source}`, second);
  }, 120_000);

  const label = (): string => `the virtual machine "${machine.name}" (id ${machine.id()})`;

  /** Adds a device whose row must hold `row`, and returns its id. */
  async function add(args: Record<string, unknown>, summary: string, row: Record<string, unknown>): Promise<number> {
    const admin = journey.admin();
    const vm = machine.id();
    const before = await admin.vmDevices(vm);
    const { value } = await journey.actThenRead({
      tool: 'vm_device_add',
      args: { vm, ...args },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Add ${summary} to ${label()}`);
        expect(plan).toContain('It read as `STOPPED` when this plan was made');
        expect(await admin.vmDevices(vm)).toEqual(before);
      },
      reads: (added) => ({ id: (added as { device_id: number }).device_id, vm, ...row }),
    });
    expect(value).toMatchObject({ confirmed: true });
    const id = (value as { device_id: number }).device_id;
    // Every device it had is as it was: adding one renumbers none.
    expect((await admin.vmDevices(vm)).filter((device) => device.id !== id)).toEqual(before);
    return id;
  }

  /** Detaches a device; the machine's own disk is the row that must still be there. */
  async function detach(id: number, left: string): Promise<void> {
    const admin = journey.admin();
    const vm = machine.id();
    const before = await admin.vmDevices(vm);
    const own = before.find((device) => device.path === `/dev/zvol/${machine.zvol}`);
    const { value } = await journey.actThenRead({
      tool: 'vm_device_detach',
      args: { id },
      planned: async (plan) => {
        expect(plan).toContain(`(device id ${id}) from ${label()}`);
        expect(plan).toContain('NO STORAGE IS DELETED');
        expect(await admin.vmDevices(vm)).toEqual(before);
      },
      reads: { id: own?.id, vm, dtype: 'DISK' },
      gone: { id },
    });
    expect(value).toMatchObject({ device_id: id, left_in_place: left, call_result: true, still_listed: false });
    expect(await admin.vmDevices(vm)).toEqual(before.filter((device) => device.id !== id));
  }

  it('adds a disk on a new zvol, detaches it leaving the zvol, and attaches that zvol again', async () => {
    const admin = journey.admin();
    const disk = { dtype: 'DISK', attributes: expect.objectContaining({ path: zvolPath, type: 'AHCI' }) as unknown };
    const id = await add(
      { kind: 'NEW_DISK', zvol_name: zvol, zvol_volsize: SMALL_VOLSIZE },
      `a new 16 MiB disk, zvol ${zvol},`,
      disk,
    );
    expect(await admin.datasetType(zvol)).toBe('VOLUME');

    const taken = await journey.planOnly('vm_device_add', { vm: machine.id(), kind: 'EXISTING_DISK', zvol_name: zvol });
    expect(taken).toMatchObject({
      failure: expect.stringContaining(`Zvol "${zvol}" is already attached to ${label()}`) as unknown,
    });

    await detach(id, zvolPath);
    expect(await admin.datasetType(zvol)).toBe('VOLUME');

    const again = await add(
      { kind: 'EXISTING_DISK', zvol_name: zvol },
      `the existing zvol ${zvol} as a disk`,
      disk,
    );
    expect(await admin.vmDiskPaths(machine.id())).toContain(zvolPath);
    await detach(again, zvolPath);
    expect(await admin.datasetType(zvol)).toBe('VOLUME');
  });

  it('adds a CD-ROM, swaps its image, and ejects it leaving the file', async () => {
    const admin = journey.admin();
    const id = await add({ kind: 'CDROM', iso_path: first }, `a CD-ROM with image ${first}`, {
      dtype: 'CDROM',
      attributes: { path: first },
    });

    const { value } = await journey.actThenRead({
      tool: 'vm_device_update',
      args: { id, iso_path: second },
      planned: async (plan) => {
        expect(plan).toContain(
          `- [${SYSTEM}] Change the image of the CD-ROM with image ${first} on ${label()} to ${second}`,
        );
        expect((await admin.vmDevices(machine.id())).find((device) => device.id === id)?.path).toBe(first);
      },
      reads: { id, dtype: 'CDROM', attributes: { path: second } },
    });
    expect(value).toMatchObject({ previous: { attributes: { path: first } }, confirmed: true });
    expect((await admin.vmDevices(machine.id())).find((device) => device.id === id)?.path).toBe(second);

    await detach(id, second);
    expect(await admin.fileSize(second)).toBe(SMALL_VOLSIZE);
  });

  it("adds a NIC and changes its card and MAC address, keeping its interface", async () => {
    const nic = await journey.admin().nicInterface();
    const id = await add({ kind: 'NIC', nic_attach: nic }, `a NIC on ${nic}`, {
      dtype: 'NIC',
      attributes: expect.objectContaining({ nic_attach: nic, type: 'E1000' }) as unknown,
    });
    const { value } = await journey.actThenRead({
      tool: 'vm_device_update',
      args: { id, nic_type: 'VIRTIO', nic_mac: MAC },
      planned: async (plan) => {
        expect(plan).toContain(
          `- [${SYSTEM}] Change the NIC on ${nic} on ${label()} to model VIRTIO, MAC address ${MAC}`,
        );
        expect(plan).toContain('`type`: E1000 → VIRTIO.');
      },
      reads: {
        id,
        dtype: 'NIC',
        attributes: expect.objectContaining({ nic_attach: nic, type: 'VIRTIO', mac: MAC }) as unknown,
      },
    });
    expect(value).toMatchObject({ previous: { attributes: { type: 'E1000' } }, confirmed: true });
  });
});
