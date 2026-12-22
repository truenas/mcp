import type { CallParams } from '@truenas/api-client';
import { firstValueFrom } from 'rxjs';
import { Role } from '@/interfaces';
import { RESERVED_ARGS } from '@/catalog/reserved-args';
import type { ApiSurface, MutatingTool, PlanStep } from '@/catalog/tool';
import { agreement, optionalCaution, recordOrNull, refuseArgs, requiredId } from '@/tools/common';
import {
  attemptDevices,
  DEVICE_IDS_FROM,
  deviceLabel,
  deviceWhat,
  listedDevice,
  readVm,
  timingSentence,
  type TimingWords,
  vmLabel,
} from '@/tools/vm-device-rows';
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
      'The sequence renumbering leaves is NOT established here.'
    : ` AFTER THIS CHANGE THE MACHINE'S DEVICES RUN, LOWEST ORDER FIRST: ${lines.join('; ')}.${tie}`;
  return (
    `${sequence} The firmware ` +
    'tries the bootable ones (disks, CD-ROMs, NICs) in that sequence, and under UEFI usually passes over a disk ' +
    'with nothing bootable on it (both unconfirmed on a live system).'
  );
}

const ORDER_TIMING: TimingWords = {
  takes: 'THE NEW ORDER TAKES',
  next: 'uses the new order',
  keeps: 'BOOT SEQUENCE',
};

function orderChange(current: number | null, requested: number): string {
  if (current === null) return `Its \`order\` could not be read now; it is set to ${requested}.`;
  if (current === requested) return `Its \`order\` is already ${requested}, so it is sent unchanged.`;
  return `Its \`order\` goes from ${current} to ${requested}.`;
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
    'reinstall; `vm_device_detach` ejects it instead. `id` is the DEVICE\'S `id` as `vm_devices` reports it, ' +
    'NOT the machine\'s; only libvirt-backed ' +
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
    const { device, vm, siblings } = await listedDevice(ctx, args.id);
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
          timingSentence(reading.state, ORDER_TIMING),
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
