import { firstValueFrom } from 'rxjs';
import type { ToolContext } from '@/catalog/tool';
import { errorText, notAList, numberOrNull, recordOrNull, textOrNull } from '@/tools/common';
import { readDevice, type VmDeviceRow } from '@/tools/vms';

/*
 * What the tools that change one libvirt VM device share: reading the devices
 * and the machine, and naming both in a plan. Not a family.
 */

export const DEVICE_IDS_FROM = ' — the `id` `vm_devices` reports for the device, not the `vm` it belongs to.';

/** Every device on the system; an id is matched on the response, never trusted to a filter. */
export async function readDevices(ctx: ToolContext): Promise<VmDeviceRow[]> {
  const rows: unknown = await firstValueFrom(ctx.system.client.api.query('vm.device.query'));
  if (!Array.isArray(rows)) throw new Error(notAList('devices'));
  return rows.map(readDevice);
}

/** For a read that something rests on: an unread listing refuses. */
export async function requiredDevices(ctx: ToolContext): Promise<VmDeviceRow[]> {
  try {
    return await readDevices(ctx);
  } catch (reason) {
    throw new Error(`The virtual machine devices could not be listed, so nothing is changed: ${errorText(reason)}`, {
      cause: reason,
    });
  }
}

export interface DeviceAttempt {
  devices: VmDeviceRow[] | null;
  error: string | null;
}

/** Caught: for a read either side of a mutation, which must neither cancel nor fail it. */
export async function attemptDevices(ctx: ToolContext): Promise<DeviceAttempt> {
  try {
    return { devices: await readDevices(ctx), error: null };
  } catch (reason) {
    return { devices: null, error: errorText(reason) };
  }
}

export interface ListedDevice {
  device: VmDeviceRow;
  vm: number;
  /** Every device of the same machine, this one included. */
  siblings: VmDeviceRow[];
}

/** An unread listing, a device not in it or one naming no machine refuses, since a plan could name nothing. */
export async function listedDevice(ctx: ToolContext, id: number): Promise<ListedDevice> {
  const devices = await requiredDevices(ctx);
  const device = devices.find((candidate) => candidate.id === id);
  if (device === undefined) {
    throw new Error(`No virtual machine device has id ${id} on this system${DEVICE_IDS_FROM}`);
  }
  if (device.vm === null) {
    throw new Error(
      `Device ${id} names no virtual machine this tool could read, so which machine it would change is not known. ` +
        'Nothing is changed.',
    );
  }
  const vm = device.vm;
  return { device, vm, siblings: devices.filter((candidate) => candidate.vm === vm) };
}

export interface VmReading {
  name: string | null;
  state: string | null;
}

/** Caught: null where the machine could not be read. */
export async function readVm(ctx: ToolContext, id: number): Promise<VmReading> {
  try {
    const rows = await firstValueFrom(ctx.system.client.api.query('vm.query', [['id', '=', id]]));
    const row = rows.find((candidate) => numberOrNull(candidate.id) === id);
    if (row === undefined) return { name: null, state: null };
    return { name: textOrNull(row.name), state: textOrNull(recordOrNull(row.status)?.['state']) };
  } catch {
    return { name: null, state: null };
  }
}

/** One of a device's allowlisted attributes as text; null where its kind has none by that name. */
export function deviceText(device: VmDeviceRow, key: string): string | null {
  return textOrNull(((device.attributes ?? {}) as Record<string, unknown>)[key]);
}

/** What a device is attached to or backed by, in the terms `vm_devices` reports. */
export function deviceWhat(device: VmDeviceRow): string {
  const path = deviceText(device, 'path');
  switch (device.dtype) {
    case 'CDROM':
      return path === null ? 'a CD-ROM whose image could not be read' : `the CD-ROM with image ${path}`;
    case 'DISK':
    case 'RAW':
      return path === null ? `a ${device.dtype} device whose path could not be read` : `the disk ${path}`;
    case 'NIC': {
      const attach = deviceText(device, 'nic_attach');
      return attach === null ? 'a NIC' : `the NIC on ${attach}`;
    }
    case null:
      return 'a device whose kind could not be read';
    default:
      return `a ${device.dtype} device`;
  }
}

export function deviceLabel(device: VmDeviceRow): string {
  return `${deviceWhat(device)} (device id ${device.id ?? 'unknown'})`;
}

export function vmLabel(vm: number, reading: Pick<VmReading, 'name'>): string {
  return `the virtual machine ${reading.name === null ? '(the system reported no name)' : `"${reading.name}"`} (id ${vm})`;
}

/** How a plan names what waits for the machine's next start. */
export interface TimingWords {
  /** Opens the rule, in capitals: `THE NEW ORDER TAKES`. */
  takes: string;
  /** Ends `so its next start …`. */
  next: string;
  /** What a running machine keeps, in capitals. */
  keeps: string;
}

export function timingSentence(state: string | null, words: TimingWords): string {
  const rule =
    ` ${words.takes} EFFECT THE NEXT TIME THE MACHINE STARTS: TrueNAS builds the machine from its stored ` +
    'devices each time it starts (unconfirmed on a live system), and this tool does not start, stop or restart it.';
  if (state === null) {
    return `${rule} Its state could not be read when this plan was made, so whether it is running now is not established.`;
  }
  if (state === 'STOPPED') {
    return `${rule} It read as \`STOPPED\` when this plan was made, so its next start ${words.next}.`;
  }
  return (
    `${rule} It read as \`${state}\` when this plan was made, so IT KEEPS ITS CURRENT ${words.keeps} UNTIL ` +
    'IT IS STARTED AGAIN — `vm_restart`, or `vm_stop` then `vm_start`; a reboot from inside the guest is not that.'
  );
}
