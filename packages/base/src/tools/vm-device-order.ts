import type { CallParams } from '@truenas/api-client';
import { firstValueFrom } from 'rxjs';
import { Role } from '@/interfaces';
import { RESERVED_ARGS } from '@/catalog/reserved-args';
import type { ApiSurface, MutatingTool, PlanStep, ToolContext } from '@/catalog/tool';
import {
  agreement,
  errorText,
  numberOrNull,
  optionalCaution,
  recordOrNull,
  refuseArgs,
  requiredId,
  textOrNull,
} from '@/tools/common';
import { readDevice, type VmDeviceRow } from '@/tools/vms';

/*
 * vm_device_order_set: one libvirt VM device's `order`, through
 * `vm.device.update` with `order` alone. TrueNAS boots a machine's devices in
 * ascending `order` and builds the machine from its stored devices at each
 * start (unconfirmed on a live system), so a change waits for the next start.
 * Nothing is detached or deleted, and the earlier value puts the device back.
 * Where another device of the machine has the order sent, the middleware
 * (`_reorder_devices` in `plugins/vm/vm_device_crud.py`, unconfirmed on a live
 * system) gives the machine's other devices new orders until none is shared.
 */

interface VmDeviceOrderArgs {
  id: number;
  order: number;
}

const VM_DEVICE_ORDER_ARGS: readonly string[] = ['id', 'order', ...RESERVED_ARGS];

const DEVICE_IDS_FROM = ' — the `id` `vm_devices` reports for the device, not the `vm` it belongs to.';

function parseVmDeviceOrderArgs(args: Record<string, unknown>): VmDeviceOrderArgs {
  refuseArgs(
    args,
    Object.keys(args).filter((key) => !VM_DEVICE_ORDER_ARGS.includes(key)),
    'this tool changes only a device\'s `order`; nothing else about a device changes here',
  );
  const id = requiredId(args['id'], DEVICE_IDS_FROM);
  const order = args['order'];
  if (typeof order !== 'number' || !Number.isSafeInteger(order) || order < 1) {
    throw new Error('"order" is required and must be a whole number, 1 or more');
  }
  return { id, order };
}

function vmDeviceUpdateParams(args: VmDeviceOrderArgs): CallParams<ApiSurface, 'vm.device.update'> {
  return [args.id, { order: args.order }];
}

/** Every device on the system; the id is matched on the response, never trusted to a filter. */
async function readDevices(ctx: ToolContext): Promise<VmDeviceRow[]> {
  const rows: unknown = await firstValueFrom(ctx.system.client.api.query('vm.device.query'));
  if (!Array.isArray(rows)) throw new Error('the system answered with something other than a list of devices');
  return rows.map(readDevice);
}

interface VmReading {
  name: string | null;
  state: string | null;
}

/** Caught: the name and state only describe; neither refuses anything. */
async function readVm(ctx: ToolContext, id: number): Promise<VmReading> {
  try {
    const rows = await firstValueFrom(ctx.system.client.api.query('vm.query', [['id', '=', id]]));
    const row = rows.find((candidate) => numberOrNull(candidate.id) === id);
    if (row === undefined) return { name: null, state: null };
    return { name: textOrNull(row.name), state: textOrNull(recordOrNull(row.status)?.['state']) };
  } catch {
    return { name: null, state: null };
  }
}

/** What a device is attached to or backed by, in the terms `vm_devices` reports. */
function deviceWhat(device: VmDeviceRow): string {
  const held = (device.attributes ?? {}) as Record<string, unknown>;
  const path = textOrNull(held['path']);
  switch (device.dtype) {
    case 'CDROM':
      return path === null ? 'a CD-ROM whose image could not be read' : `the CD-ROM with image ${path}`;
    case 'DISK':
    case 'RAW':
      return path === null ? `a ${device.dtype} device whose path could not be read` : `the disk ${path}`;
    case 'NIC': {
      const attach = textOrNull(held['nic_attach']);
      return attach === null ? 'a NIC' : `the NIC on ${attach}`;
    }
    case null:
      return 'a device whose kind could not be read';
    default:
      return `a ${device.dtype} device`;
  }
}

function deviceLabel(device: VmDeviceRow): string {
  return `${deviceWhat(device)} (device id ${device.id ?? 'unknown'})`;
}

function vmLabel(vm: number, reading: VmReading): string {
  return `the virtual machine ${reading.name === null ? '(the system reported no name)' : `"${reading.name}"`} (id ${vm})`;
}

/** Ascending `order`, an unread order last, ties by device id. */
function bootSequence(devices: readonly VmDeviceRow[]): VmDeviceRow[] {
  const rank = (device: VmDeviceRow): number => device.order ?? Number.POSITIVE_INFINITY;
  return [...devices].sort((a, b) => rank(a) - rank(b) || (a.id ?? 0) - (b.id ?? 0));
}

/** The machine's other devices that have the requested order, and those whose order could not be read. */
interface OrderHolders {
  same: VmDeviceRow[];
  unread: VmDeviceRow[];
}

function orderHolders(siblings: readonly VmDeviceRow[], args: VmDeviceOrderArgs): OrderHolders {
  const others = siblings.filter((sibling) => sibling.id !== args.id);
  return {
    same: others.filter((other) => other.order === args.order),
    unread: others.filter((other) => other.order === null),
  };
}

function renumberSentence({ same, unread }: OrderHolders, order: number): string {
  if (same.length > 0) {
    return (
      ` ORDER ${order} IS ALREADY THAT OF ${same.map(deviceLabel).join(' and ')}, SO TRUENAS MAY RENUMBER THE ` +
      "MACHINE'S OTHER DEVICES, any of them, so that no two share an order (read from the TrueNAS implementation, " +
      'unconfirmed on a live system). Setting this device back does not undo that. An order no other device of ' +
      'the machine has avoids it.'
    );
  }
  if (unread.length > 0) {
    return (
      ` The order of ${unread.map(deviceLabel).join(' and ')} could not be read, so whether another device already ` +
      `has order ${order} is NOT established; if one does, TrueNAS may renumber the machine's other devices ` +
      '(unconfirmed on a live system).'
    );
  }
  return '';
}

function renumberCaution({ same, unread }: OrderHolders, order: number): string | undefined {
  if (same.length > 0) {
    const have = same.length === 1 ? 'has' : 'have';
    return `TrueNAS may renumber the machine's other devices: ${same.map(deviceWhat).join(' and ')} already ${have} order ${order}`;
  }
  if (unread.length > 0) return `Whether another device of the machine already has order ${order} is not established`;
  return undefined;
}

function sequenceSentence(devices: readonly VmDeviceRow[], changed: number, collides: boolean): string {
  const lines = bootSequence(devices).map(
    (device, index) =>
      `${index + 1}. ${device.dtype ?? 'unknown kind'}, ${deviceLabel(device)}, order ${device.order ?? 'unreadable'}` +
      (device.id === changed ? ' ← this change' : ''),
  );
  const orders = devices.map((device) => device.order).filter((order) => order !== null);
  const tie = new Set(orders).size < orders.length
    ? ' Two or more devices share an order; which of them TrueNAS puts first is NOT established here, and they are listed by device id.'
    : '';
  const sequence = collides
    ? ` WITH THIS CHANGE AND BEFORE ANY RENUMBERING THE MACHINE'S DEVICES ARE, LOWEST ORDER FIRST: ${lines.join('; ')}. ` +
      'The sequence renumbering leaves is NOT established here; the result lists it.'
    : ` AFTER THIS CHANGE THE MACHINE'S DEVICES RUN, LOWEST ORDER FIRST: ${lines.join('; ')}.${tie}`;
  return (
    `${sequence} The firmware ` +
    'tries the bootable ones (disks, CD-ROMs, NICs) in that sequence, and under UEFI usually passes over a disk ' +
    'with nothing bootable on it (both unconfirmed on a live system).'
  );
}

function timingSentence(reading: VmReading): string {
  const rule =
    ' THE NEW ORDER TAKES EFFECT THE NEXT TIME THE MACHINE STARTS: TrueNAS builds the machine from its stored ' +
    'devices each time it starts (unconfirmed on a live system), and this tool does not start, stop or restart it.';
  if (reading.state === null) {
    return `${rule} Its state could not be read when this plan was made, so whether it is running now is not established.`;
  }
  if (reading.state === 'STOPPED') {
    return `${rule} It read as \`STOPPED\` when this plan was made, so its next start uses the new order.`;
  }
  return (
    `${rule} It read as \`${reading.state}\` when this plan was made, so IT KEEPS ITS CURRENT BOOT SEQUENCE UNTIL ` +
    'IT IS STARTED AGAIN — `vm_restart`, or `vm_stop` then `vm_start`; a reboot from inside the guest is not that.'
  );
}

function orderChange(current: number | null, requested: number): string {
  if (current === null) return `Its \`order\` could not be read now; it is set to ${requested}.`;
  if (current === requested) return `Its \`order\` is already ${requested}, so it is sent unchanged.`;
  return `Its \`order\` goes from ${current} to ${requested}.`;
}

/** Plan-time: an unread listing or a device not in it refuses, since the plan could name nothing. */
async function plannedDevice(
  ctx: ToolContext,
  args: VmDeviceOrderArgs,
): Promise<{ device: VmDeviceRow; vm: number; siblings: VmDeviceRow[] }> {
  let devices: VmDeviceRow[];
  try {
    devices = await readDevices(ctx);
  } catch (reason) {
    throw new Error(`The virtual machine devices could not be listed, so nothing is changed: ${errorText(reason)}`, {
      cause: reason,
    });
  }
  const device = devices.find((candidate) => candidate.id === args.id);
  if (device === undefined) {
    throw new Error(`No virtual machine device has id ${args.id} on this system${DEVICE_IDS_FROM}`);
  }
  if (device.vm === null) {
    throw new Error(
      `Device ${args.id} names no virtual machine this tool could read, so the plan could not say whose boot ` +
        'sequence it changes. Nothing is changed.',
    );
  }
  const vm = device.vm;
  return { device, vm, siblings: devices.filter((candidate) => candidate.vm === vm) };
}

interface DeviceAttempt {
  devices: VmDeviceRow[] | null;
  error: string | null;
}

/** Caught: a read either side of the update must neither cancel nor fail it. */
async function attemptDevices(ctx: ToolContext): Promise<DeviceAttempt> {
  try {
    return { devices: await readDevices(ctx), error: null };
  } catch (reason) {
    return { devices: null, error: errorText(reason) };
  }
}

const VM_DEVICE_ORDER_GUIDANCE =
  '`requested` is exactly what was sent besides the device id. `lookup` is `FOUND`, `NOT_FOUND` (the listing ' +
  'before the call had no device with that id) or `UNREADABLE` (the listing failed, with `lookup_error`); the ' +
  'update is sent in all three, and `previous_order` is null under the last two or where the order could not ' +
  'be read. `device` is the device the update answered with, in the shape `vm_devices` reports, null where the ' +
  'answer was not a record — which is not evidence nothing changed. `confirmed` is whether `device.order` is ' +
  'the order sent: FALSE IS NOT A SUCCESS, and null is an order that could not be read. `boot_sequence` is ' +
  "every device of the device's machine as listed immediately after the call, lowest `order` first, an " +
  'unreadable order last and ties by device id; it is null where that listing failed, with ' +
  '`sequence_read_error` naming why, or where no machine could be read off `device`. It is the stored ' +
  'configuration, with any new order TrueNAS gave another device of the machine because it had the order sent; ' +
  'the plan listed the orders those devices had when it was made. A machine that was running when the call was ' +
  'made still runs on its previous sequence until it is next started, and the plan said whether it was running.';

export const vmDeviceOrderSet: MutatingTool = {
  name: 'vm_device_order_set',
  description:
    "Changes one virtual machine device's `order`, the place it takes in the machine's boot sequence, on a " +
    'TrueNAS system. Two-phase: called without a confirmation_token it returns a plan for user approval; called ' +
    'with one it sends the change. Its use: after a guest is installed from a CD-ROM, give the CD-ROM a higher ' +
    '`order` than the disk, so the machine boots the installed disk and the image stays attached for a later ' +
    'reinstall. `id` is the DEVICE\'S `id` as `vm_devices` reports it, NOT the machine\'s; only libvirt-backed ' +
    'machines have devices there. TrueNAS tries devices lowest `order` first; `vm_create` gives its NIC 1002 ' +
    'and its disk 1001, except that with a CD-ROM, whichever of the two its `boot_order` puts first (the CD-ROM ' +
    'unless asked) gets 1000. The plan names the device by kind and ' +
    "path as well as id, states its order now and as requested, and lists the machine's whole " +
    'sequence. ONLY `order` IS SENT: nothing is attached, detached or deleted. WHERE ANOTHER DEVICE OF THE ' +
    'MACHINE HAS THAT `order`, TRUENAS MAY RENUMBER THE OTHERS; the plan names it, and an unused `order` avoids it. ' +
    'THE MACHINE IS NOT STARTED, STOPPED OR RESTARTED: the new order takes effect the next time it starts, so ' +
    'a running machine keeps its current sequence until `vm_restart` or `vm_stop` and `vm_start`, and the plan ' +
    'says which case it is. Those effects are read from the TrueNAS implementation and not checked against a ' +
    'live system. The system may validate the whole device again and refuse, for example a CD-ROM whose image ' +
    'is gone, which leaves it unchanged. THE PLAN FAILS for a device id the system does not list. ' +
    '`destructiveness` is `reversible`: the same call with the earlier order puts that device back, not any renumbered.',
  resultGuidance: VM_DEVICE_ORDER_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      id: {
        type: 'integer',
        description: "The device's numeric `id` as `vm_devices` reports it, on the system being targeted.",
      },
      order: {
        type: 'integer',
        minimum: 1,
        description: 'The new `order`; the machine tries its devices lowest first.',
      },
    },
    required: ['id', 'order'],
  },
  requiredRole: Role.Full,
  mutating: true,
  destructiveness: 'reversible',
  // A device id means a different device on every system.
  singleSystem: true,
  normalizeArgs(rawArgs) {
    return { ...parseVmDeviceOrderArgs(rawArgs) };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const args = parseVmDeviceOrderArgs(rawArgs);
    const { device, vm, siblings } = await plannedDevice(ctx, args);
    const reading = await readVm(ctx, vm);
    const after = siblings.map((sibling) => (sibling.id === args.id ? { ...sibling, order: args.order } : sibling));
    const machine = vmLabel(vm, reading);
    const holders = orderHolders(siblings, args);
    const collides = holders.same.length > 0;
    return [
      {
        method: 'vm.device.query',
        params: [[], {}],
        description:
          `List every virtual machine device on this system, to report device ${args.id}'s order before the ` +
          'change. Changes nothing, and the change is sent whatever it answers. THIS SAME READ IS MADE AGAIN ' +
          "IMMEDIATELY AFTER THE CALL, to report the machine's resulting boot sequence — it is listed once " +
          'because it is one call made twice.',
        summary: `Check the boot order of the devices of ${machine}`,
        kind: 'check',
      },
      {
        method: 'vm.device.update',
        params: vmDeviceUpdateParams(args),
        description:
          `Change the boot order of ${deviceLabel(device)}, a ${device.dtype ?? 'device of unread kind'} of ` +
          `${machine}. ${orderChange(device.order, args.order)} Only \`order\` is sent: the device stays ` +
          'attached, nothing is deleted, and the same call with its earlier order puts it back.' +
          renumberSentence(holders, args.order) +
          sequenceSentence(after, args.id, collides) +
          timingSentence(reading),
        summary: `Set the boot order of ${deviceWhat(device)} on ${machine} to ${args.order}`,
        ...optionalCaution(renumberCaution(holders, args.order)),
        kind: 'change',
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const args = parseVmDeviceOrderArgs(rawArgs);
    const before = await attemptDevices(ctx);
    const previous = before.devices?.find((candidate) => candidate.id === args.id) ?? null;
    const answer: unknown = await firstValueFrom(
      ctx.system.client.api.call('vm.device.update', vmDeviceUpdateParams(args)),
    );
    const device = recordOrNull(answer) === null ? null : readDevice(answer);
    const vm = device?.vm ?? previous?.vm ?? null;
    const after = await attemptDevices(ctx);
    return {
      device_id: args.id,
      requested: { order: args.order },
      lookup: before.error !== null ? 'UNREADABLE' : previous === null ? 'NOT_FOUND' : 'FOUND',
      lookup_error: before.error,
      previous_order: previous?.order ?? null,
      device,
      confirmed: device === null ? null : agreement({ order: args.order }, { order: device.order }),
      boot_sequence:
        after.devices === null || vm === null
          ? null
          : bootSequence(after.devices.filter((candidate) => candidate.vm === vm)),
      sequence_read_error: after.error,
    };
  },
};
