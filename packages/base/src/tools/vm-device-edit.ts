import type { CallParams } from '@truenas/api-client';
import { firstValueFrom } from 'rxjs';
import { Role } from '@/interfaces';
import { RESERVED_ARGS } from '@/catalog/reserved-args';
import type { ApiSurface, MutatingTool, PlanStep, ToolContext } from '@/catalog/tool';
import {
  agreement,
  booleanOrNull,
  checkNewDatasetName,
  optionalCaution,
  plainPathArg,
  recordOrNull,
  refuseArgs,
  requiredId,
  RESERVED_DATASET_NAMES,
  sizeText,
  textOrNull,
} from '@/tools/common';
import {
  attemptDevices,
  DEVICE_IDS_FROM,
  deviceLabel,
  deviceText,
  deviceWhat,
  listedDevice,
  type ListedDevice,
  readVm,
  requiredDevices,
  timingSentence,
  type TimingWords,
  vmLabel,
} from '@/tools/vm-device-rows';
import {
  checkIsoPath,
  checkNewZvol,
  checkNicAttach,
  choiceArg,
  countArg,
  diskBusSentence,
  libvirtVmById,
  nicSentence,
  plannedDatasetRead,
  readDevice,
  readPoolSpace,
  textArg,
  VM_DISK_BUSES,
  VM_NIC_MAC,
  VM_NIC_TYPES,
  type VmDeviceCreateFields,
  type VmDeviceRow,
  type VmDiskBus,
  type VmNicType,
  zvolSpaceSentence,
} from '@/tools/vms';

/*
 * vm_device_add, vm_device_update and vm_device_detach: one device of an
 * existing libvirt VM. Read from the middleware (`plugins/vm/vm_device_crud.py`),
 * unconfirmed on a live system: an update merges `attributes` into the stored
 * ones; a delete is refused while the machine is RUNNING or SUSPENDED; and a
 * create or update storing an `order` another device of the machine has
 * renumbers the others. A create sent without an `order` stores none, so it
 * renumbers nothing. Each `execute` lists the devices again and refuses what
 * the plan would have refused on that listing.
 */

const VM_IDS_FROM = ' — the `id` `vms_list` reports for an entry whose `source` is `vm`';

const ISO_EXAMPLE = '/mnt/tank/isos/installer.iso';

/** The kinds this file changes; a display device carries a password, and passthrough is not covered. */
const DETACHABLE: readonly (string | null)[] = ['DISK', 'RAW', 'CDROM', 'NIC'];

const HARDWARE: TimingWords = {
  takes: 'THIS TAKES',
  next: 'uses it',
  keeps: 'DEVICES AS THEY ARE',
};

/** Null counts as not given, so a host that fills every optional field with null is not refused. */
function given(args: Record<string, unknown>): string[] {
  return Object.keys(args).filter((key) => args[key] != null);
}

/**
 * Lower case with colons. libvirt parses no other spelling, and an update is
 * stored as sent, so another one would stop the machine from starting.
 */
function macArg(args: Record<string, unknown>): string | null {
  const mac = textArg(args, 'nic_mac', false);
  if (mac === null) return null;
  if (!VM_NIC_MAC.test(mac)) {
    throw new Error(`"nic_mac" must be six two-digit hex bytes, such as "00:a0:98:11:22:33"; "${mac}" is not`);
  }
  return plainMac(mac);
}

function plainMac(mac: string): string {
  const digits = mac.replace(/[:-]/g, '').toLowerCase();
  return (digits.match(/../g) ?? []).join(':');
}

/** The middleware's `zvol_name_to_path`. */
function zvolPath(name: string): string {
  return `/dev/zvol/${name.replaceAll(' ', '+')}`;
}

function zvolName(path: string | null): string | null {
  return path?.startsWith('/dev/zvol/') === true ? path.slice('/dev/zvol/'.length).replaceAll('+', ' ') : null;
}

/** What backs a disk or a CD-ROM; a disk the system names only by its zvol gives that zvol's path. */
function backing(device: VmDeviceRow): string | null {
  const zvol = deviceText(device, 'zvol_name');
  return deviceText(device, 'path') ?? (zvol === null ? null : zvolPath(zvol));
}

function deviceMac(device: VmDeviceRow): string | null {
  const mac = deviceText(device, 'mac');
  return mac === null ? null : plainMac(mac);
}

/** The middleware refuses a path or MAC that another device of the same machine has. */
function refuseDuplicate(
  others: readonly VmDeviceRow[],
  wanted: { path: string | null; mac: string | null },
): void {
  const samePath = others.find((device) => wanted.path !== null && backing(device) === wanted.path);
  if (samePath !== undefined) {
    throw new Error(
      `The machine already has "${wanted.path}", as ${deviceLabel(samePath)}, and TrueNAS refuses it twice on one ` +
        'machine. Nothing is changed.',
    );
  }
  const sameMac = others.find((device) => wanted.mac !== null && deviceMac(device) === wanted.mac);
  if (sameMac !== undefined) {
    throw new Error(
      `The machine already has a NIC with the MAC address ${wanted.mac}, ${deviceLabel(sameMac)}, and TrueNAS ` +
        'refuses the same one twice on one machine. Nothing is changed.',
    );
  }
}

function duringNextStart(state: string | null): string {
  return state === null || state === 'STOPPED' ? '' : ', from its next start';
}

function listingStep(why: string, summary: string): PlanStep {
  return {
    method: 'vm.device.query',
    params: [[], {}],
    description: `List every virtual machine device on this system, ${why} Changes nothing.`,
    summary,
    kind: 'check',
  };
}

const ISO_OWNER =
  ' Where the user virtual machines run as cannot read the image, TrueNAS may change the owner of the file to ' +
  'that user, and it may refuse an image kept directly in a pool\'s root dataset (both unconfirmed).';

/* vm_device_add */

type AddKind = 'NEW_DISK' | 'EXISTING_DISK' | 'NIC' | 'CDROM';

/** The arguments each kind takes beside `vm`, `kind` and `order`. */
const ADD_FIELDS: Record<AddKind, readonly string[]> = {
  NEW_DISK: ['zvol_name', 'zvol_volsize', 'disk_bus'],
  EXISTING_DISK: ['zvol_name', 'disk_bus'],
  NIC: ['nic_attach', 'nic_type', 'nic_mac'],
  CDROM: ['iso_path'],
};

/** The `order` TrueNAS reports for a device stored without one (`vm_device_crud.py`). */
const DEFAULT_ORDER: Record<AddKind, number> = { NEW_DISK: 1001, EXISTING_DISK: 1001, NIC: 1002, CDROM: 1000 };

type AddDevice =
  | { kind: 'NEW_DISK'; zvol_name: string; zvol_volsize: number; disk_bus: VmDiskBus }
  | { kind: 'EXISTING_DISK'; zvol_name: string; disk_bus: VmDiskBus }
  | { kind: 'NIC'; nic_attach: string; nic_type: VmNicType; nic_mac: string | null }
  | { kind: 'CDROM'; iso_path: string };

interface AddArgs {
  vm: number;
  order: number | null;
  device: AddDevice;
}

function existingZvolArg(args: Record<string, unknown>): string {
  const name = textArg(args, 'zvol_name', true) as string;
  checkNewDatasetName(name, 'zvol', 'tank/vms/imported-disk');
  if (name.split('/').some((segment) => RESERVED_DATASET_NAMES.includes(segment))) {
    throw new Error(`"${name}" is inside a dataset TrueNAS keeps for itself, so this tool does not attach it`);
  }
  return name;
}

function parseAddDevice(args: Record<string, unknown>, kind: AddKind): AddDevice {
  switch (kind) {
    case 'NEW_DISK': {
      const zvol = textArg(args, 'zvol_name', true) as string;
      checkNewDatasetName(zvol, 'zvol', 'tank/vms/second-disk');
      return {
        kind,
        zvol_name: zvol,
        zvol_volsize: countArg(args, 'zvol_volsize', null),
        disk_bus: choiceArg(args, 'disk_bus', VM_DISK_BUSES, 'AHCI'),
      };
    }
    case 'EXISTING_DISK':
      return { kind, zvol_name: existingZvolArg(args), disk_bus: choiceArg(args, 'disk_bus', VM_DISK_BUSES, 'AHCI') };
    case 'NIC':
      return {
        kind,
        nic_attach: textArg(args, 'nic_attach', true) as string,
        nic_type: choiceArg(args, 'nic_type', VM_NIC_TYPES, 'E1000'),
        nic_mac: macArg(args),
      };
    case 'CDROM':
      return { kind, iso_path: plainPathArg(textArg(args, 'iso_path', true), 'iso_path', ISO_EXAMPLE) };
  }
}

function parseAddArgs(args: Record<string, unknown>): AddArgs {
  const kind = args['kind'];
  if (typeof kind !== 'string' || !Object.hasOwn(ADD_FIELDS, kind)) {
    throw new Error(
      `"kind" is required and must be one of ${Object.keys(ADD_FIELDS).join(', ')}; a display device and USB or ` +
        'PCI passthrough are not added here',
    );
  }
  const known = kind as AddKind;
  const taken = ['vm', 'kind', 'order', ...ADD_FIELDS[known], ...RESERVED_ARGS];
  refuseArgs(
    args,
    given(args).filter((key) => !taken.includes(key)),
    `beside "vm" and "order", kind ${known} takes ${ADD_FIELDS[known].map((field) => `"${field}"`).join(', ')}`,
  );
  const vm = args['vm'];
  if (typeof vm !== 'number' || !Number.isInteger(vm)) {
    throw new Error(`"vm" is required and must be a whole number${VM_IDS_FROM}`);
  }
  return {
    vm,
    order: args['order'] == null ? null : countArg(args, 'order', null),
    device: parseAddDevice(args, known),
  };
}

function addRequested(args: AddArgs): Record<string, unknown> {
  const fields = Object.entries({ vm: args.vm, ...args.device, order: args.order });
  return Object.fromEntries(fields.filter(([, value]) => value !== null));
}

function addAttributes(device: AddDevice): VmDeviceCreateFields['attributes'] {
  switch (device.kind) {
    case 'NEW_DISK':
      return {
        dtype: 'DISK',
        type: device.disk_bus,
        create_zvol: true,
        zvol_name: device.zvol_name,
        zvol_volsize: device.zvol_volsize,
      };
    case 'EXISTING_DISK':
      return { dtype: 'DISK', type: device.disk_bus, path: zvolPath(device.zvol_name) };
    case 'NIC':
      return {
        dtype: 'NIC',
        type: device.nic_type,
        nic_attach: device.nic_attach,
        ...(device.nic_mac === null ? {} : { mac: device.nic_mac }),
      };
    case 'CDROM':
      return { dtype: 'CDROM', path: device.iso_path };
  }
}

function addParams(args: AddArgs): CallParams<ApiSurface, 'vm.device.create'> {
  return [
    { vm: args.vm, attributes: addAttributes(args.device), ...(args.order === null ? {} : { order: args.order }) },
  ];
}

/**
 * One zvol in two running guests is corrupted, so any device on the system
 * that has it refuses, and so does a disk that could be it but was not read.
 * A new zvol is checked too: a device can outlive the zvol it names.
 */
async function refuseZvolInUse(ctx: ToolContext, devices: readonly VmDeviceRow[], zvol: string): Promise<void> {
  const holder = devices.find((device) => backing(device) === zvolPath(zvol));
  if (holder !== undefined) {
    const machine =
      holder.vm === null ? 'a virtual machine whose id could not be read' : vmLabel(holder.vm, await readVm(ctx, holder.vm));
    throw new Error(
      `Zvol "${zvol}" is already attached to ${machine}, as device id ${holder.id ?? 'unknown'}, and two running ` +
        'machines writing to one zvol corrupt it. Nothing is changed. `vm_device_detach` detaches it there first.',
    );
  }
  const unread = devices.find(
    (device) => device.dtype === null || (['DISK', 'RAW'].includes(device.dtype) && backing(device) === null),
  );
  if (unread !== undefined) {
    throw new Error(
      `Whether zvol "${zvol}" is attached already is not known: what backs ${deviceLabel(unread)}, on virtual ` +
        `machine id ${unread.vm ?? 'unknown'}, could not be read. Nothing is changed.`,
    );
  }
}

/** Made on the plan's listing, and again on the one `execute` reads. */
async function refuseAddConflicts(ctx: ToolContext, devices: readonly VmDeviceRow[], args: AddArgs): Promise<void> {
  const { device } = args;
  if ('zvol_name' in device) await refuseZvolInUse(ctx, devices, device.zvol_name);
  const siblings = devices.filter((candidate) => candidate.vm === args.vm);
  refuseDuplicate(siblings, {
    path: device.kind === 'CDROM' ? device.iso_path : null,
    mac: device.kind === 'NIC' ? device.nic_mac : null,
  });
  const holder = args.order === null ? undefined : siblings.find((candidate) => candidate.order === args.order);
  if (holder !== undefined) {
    throw new Error(
      `"order" ${args.order} is held by ${deviceLabel(holder)} of the same machine, and TrueNAS would renumber the ` +
        'machine\'s other devices to make room. Choose an order no device of the machine has. Nothing is changed.',
    );
  }
}

async function checkExistingZvol(ctx: ToolContext, zvol: string): Promise<void> {
  const row = await plannedDatasetRead(ctx, zvol, 'Zvol');
  if (row === null) {
    throw new Error(
      `No zvol named "${zvol}" exists on this system — \`storage_list_datasets\` reports each one's \`id\`, and ` +
        'kind NEW_DISK makes one',
    );
  }
  const type = textOrNull(row['type']);
  if (type !== 'VOLUME') {
    throw new Error(
      `"${zvol}" ${type === null ? 'has a type that could not be read' : `is a ${type}, not a zvol`}, and only a ` +
        'zvol is attached as a disk here',
    );
  }
}

interface AddAccount {
  what: string;
  description: string;
  caution?: string;
}

/** The plan-time checks of one kind, and what the plan says about it. */
async function accountOfAdd(ctx: ToolContext, device: AddDevice): Promise<AddAccount> {
  switch (device.kind) {
    case 'NEW_DISK': {
      const { zvol_name: zvol, zvol_volsize: volsize } = device;
      await checkNewZvol(ctx, zvol, 'Kind EXISTING_DISK attaches a zvol that exists');
      const pool = zvol.slice(0, zvol.indexOf('/'));
      const space = zvolSpaceSentence(
        pool,
        volsize,
        await readPoolSpace(ctx, pool),
        'THIS CALL IS REFUSED, and nothing is made.',
      );
      return {
        what: `a new ${sizeText(volsize)} disk, zvol ${zvol},`,
        description:
          `a disk on a NEW zvol "${zvol}", which this call creates. ${diskBusSentence(device.disk_bus)} ${space} ` +
          'NO TOOL IN THIS CATALOG DELETES A ZVOL.',
      };
    }
    case 'EXISTING_DISK':
      await checkExistingZvol(ctx, device.zvol_name);
      return {
        what: `the existing zvol ${device.zvol_name} as a disk`,
        description:
          `a disk on the EXISTING zvol "${device.zvol_name}". The machine can then read, change and overwrite ` +
          `everything on it. ${diskBusSentence(device.disk_bus)} No virtual machine \`vm_devices\` lists has it ` +
          'attached. Whether an iSCSI extent, an NVMe-oF namespace, a legacy incus VM or anything else uses it was ' +
          'NOT checked, and a second writer would corrupt it.',
        caution: `The machine can overwrite everything on ${device.zvol_name}`,
      };
    case 'NIC':
      await checkNicAttach(ctx, device.nic_attach);
      return {
        what: `a NIC on ${device.nic_attach}`,
        description:
          `a network interface attached to host interface "${device.nic_attach}", which \`network_interfaces\` ` +
          `lists. ${nicSentence({ nicType: device.nic_type, nicMac: device.nic_mac })}`,
      };
    case 'CDROM': {
      const type = await checkIsoPath(ctx, device.iso_path);
      return {
        what: `a CD-ROM with image ${device.iso_path}`,
        description:
          `a CD-ROM holding "${device.iso_path}", which \`filesystem.stat\` read ` +
          `${type === null ? 'without stating its type' : `as \`${type}\``}.${ISO_OWNER}`,
      };
    }
  }
}

function addOrderSentence(args: AddArgs, siblings: readonly VmDeviceRow[]): string {
  if (args.order !== null) {
    return ` It is sent with \`order\` ${args.order}, which no other device of the machine has; the lowest is tried first.`;
  }
  const usual = DEFAULT_ORDER[args.device.kind];
  const tied = siblings.filter((device) => device.order === usual);
  const tie =
    tied.length === 0
      ? ''
      : ` ${tied.map(deviceLabel).join(' and ')} already ${tied.length === 1 ? 'has' : 'have'} that order, and which ` +
        'of them the machine tries first is NOT established here: pass `order`, or use `vm_device_order_set` afterwards, to settle it.';
  return (
    ` No \`order\` is sent, so no other device is renumbered and TrueNAS reports its default for the kind, ${usual} ` +
    `(unconfirmed).${tie}`
  );
}

/** What was sent beside what the answered device holds; a field not sent is not compared. */
function addConfirmed(args: AddArgs, device: VmDeviceRow): boolean | null {
  const sent: Record<string, unknown> = { ...addAttributes(args.device) };
  const wanted: Record<string, string | number> = { vm: args.vm, dtype: String(sent['dtype']) };
  const got: Record<string, string | number | null> = { vm: device.vm, dtype: device.dtype };
  if ('zvol_name' in args.device) {
    [wanted['path'], got['path']] = [zvolPath(args.device.zvol_name), backing(device)];
  }
  if (args.device.kind === 'CDROM') [wanted['path'], got['path']] = [args.device.iso_path, backing(device)];
  for (const key of ['type', 'nic_attach']) {
    const value = textOrNull(sent[key]);
    if (value !== null) [wanted[key], got[key]] = [value, deviceText(device, key)];
  }
  if (args.device.kind === 'NIC' && args.device.nic_mac !== null) {
    [wanted['mac'], got['mac']] = [args.device.nic_mac, deviceMac(device)];
  }
  if (args.order !== null) [wanted['order'], got['order']] = [args.order, device.order];
  return agreement(wanted, got);
}

const DEVICE_ANSWER =
  '`device` is the device the call answered with, in the shape `vm_devices` reports, never copied from what was ' +
  'sent, and null where the answer was not a record, which is NOT evidence that nothing changed: `vm_devices` ' +
  'shows what is stored. `confirmed` is whether `device` holds everything that was sent: FALSE IS NOT A SUCCESS, ' +
  'and null is a value that could not be read. It is the stored configuration: a machine that was running still ' +
  'has its earlier devices until it is next started, and the plan said whether it was running.';

export const vmDeviceAdd: MutatingTool = {
  name: 'vm_device_add',
  description:
    'Adds one device to an existing virtual machine on a TrueNAS system. Two-phase: without a confirmation_token ' +
    'it returns a plan for user approval; with one it adds the device. `vm` is the numeric `id` `vms_list` reports ' +
    'where `source` is `vm`; no other machine can be changed. `kind` is NEW_DISK, a disk on a zvol this call ' +
    'creates (`zvol_name`, `zvol_volsize`, `disk_bus`); EXISTING_DISK, a disk on a zvol that exists, such as one ' +
    '`vm_disk_image_import` made (`zvol_name`, `disk_bus`); NIC (`nic_attach`, `nic_type`, `nic_mac`); or CDROM ' +
    '(`iso_path`). An argument of another kind is refused. THE PLAN FAILS where any virtual machine `vm_devices` ' +
    'lists already has the zvol, naming it, or where that could not be read: two running machines writing to one ' +
    'zvol corrupt it. Other users of a zvol, such as an iSCSI extent, are NOT checked. It also fails for a zvol, ' +
    'parent dataset, interface or image that is not there, and for an `order` the machine already uses. Without ' +
    '`order`, the kind\'s default applies and no other device moves; `vm_device_order_set` changes it later. THE ' +
    'MACHINE IS NOT STARTED, STOPPED OR RESTARTED: the device is there from its next start, and the plan says ' +
    'whether it is running now. A display device and USB or PCI passthrough are not added here. ' +
    '`destructiveness` is `reversible`: `vm_device_detach` takes the device off again, but NO TOOL HERE DELETES A ' +
    'ZVOL, so one made by NEW_DISK stays.',
  resultGuidance:
    '`requested` is exactly what was asked for. `device_id` is the new device\'s id, which `vm_device_update`, ' +
    `\`vm_device_order_set\` and \`vm_device_detach\` take. ${DEVICE_ANSWER}`,
  inputSchema: {
    type: 'object',
    properties: {
      vm: { type: 'integer', description: "The virtual machine's numeric `id` from `vms_list`." },
      kind: { type: 'string', enum: Object.keys(ADD_FIELDS), description: 'What to add.' },
      zvol_name: {
        type: 'string',
        minLength: 1,
        description:
          'The zvol\'s full name, e.g. "tank/vms/data". NEW_DISK: its parent must exist and it must not. ' +
          'EXISTING_DISK: it must exist.',
      },
      zvol_volsize: { type: 'integer', minimum: 1, description: "NEW_DISK: the new zvol's size in bytes." },
      disk_bus: {
        type: 'string',
        enum: Object.keys(VM_DISK_BUSES),
        description: "The disk's controller. Default AHCI; VIRTIO needs a virtio driver in the guest.",
      },
      nic_attach: {
        type: 'string',
        minLength: 1,
        description: 'NIC: the host interface, by the `name` `network_interfaces` reports.',
      },
      nic_type: { type: 'string', enum: Object.keys(VM_NIC_TYPES), description: "The NIC's model. Default E1000." },
      nic_mac: {
        type: 'string',
        pattern: VM_NIC_MAC.source,
        description: 'The NIC\'s MAC address, e.g. "00:a0:98:11:22:33". Omitted, the system generates one.',
      },
      iso_path: { type: 'string', minLength: 1, description: `CDROM: the image on the system, e.g. "${ISO_EXAMPLE}".` },
      order: {
        type: 'integer',
        minimum: 1,
        description: 'Optional; its place in the boot sequence, lowest first. No device of the machine may have it.',
      },
    },
    required: ['vm', 'kind'],
  },
  requiredRole: Role.Full,
  mutating: true,
  // Nothing in this catalog deletes a zvol NEW_DISK makes; the description says so.
  destructiveness: 'reversible',
  // A VM id means a different machine on every system.
  singleSystem: true,
  normalizeArgs(rawArgs) {
    return addRequested(parseAddArgs(rawArgs));
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const args = parseAddArgs(rawArgs);
    const { row } = await libvirtVmById(ctx.system, args.vm);
    const devices = await requiredDevices(ctx);
    await refuseAddConflicts(ctx, devices, args);
    const account = await accountOfAdd(ctx, args.device);
    const machine = vmLabel(args.vm, row);
    return [
      listingStep(
        'to check again that nothing it holds conflicts with this device. The device is not added if something does, ' +
          'or if the list cannot be read.',
        `Check that nothing attached conflicts with the new device on ${machine}`,
      ),
      {
        method: 'vm.device.create',
        params: addParams(args),
        description:
          `Add to ${machine} ${account.description}` +
          addOrderSentence(args, devices.filter((device) => device.vm === args.vm)) +
          timingSentence(row.state, HARDWARE),
        summary: `Add ${account.what} to ${machine}${duringNextStart(row.state)}`,
        ...optionalCaution(account.caution),
        kind: 'change',
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const args = parseAddArgs(rawArgs);
    await refuseAddConflicts(ctx, await requiredDevices(ctx), args);
    const answer: unknown = await firstValueFrom(ctx.system.client.api.call('vm.device.create', addParams(args)));
    const device = recordOrNull(answer) === null ? null : readDevice(answer);
    return {
      requested: addRequested(args),
      device_id: device?.id ?? null,
      device,
      confirmed: device === null ? null : addConfirmed(args, device),
    };
  },
};

/* vm_device_update */

interface UpdateArgs {
  id: number;
  isoPath: string | null;
  nicAttach: string | null;
  nicType: VmNicType | null;
  nicMac: string | null;
}

const UPDATE_FIELDS: readonly string[] = ['iso_path', 'nic_attach', 'nic_type', 'nic_mac'];

function parseUpdateArgs(args: Record<string, unknown>): UpdateArgs {
  refuseArgs(
    args,
    given(args).filter((key) => !['id', ...UPDATE_FIELDS, ...RESERVED_ARGS].includes(key)),
    "this tool changes a CD-ROM's `iso_path`, or a NIC's `nic_attach`, `nic_type` and `nic_mac`; " +
      '`vm_device_order_set` changes the order, and a disk is changed by detaching it and adding another',
  );
  const id = requiredId(args['id'], DEVICE_IDS_FROM);
  const fields = given(args).filter((key) => UPDATE_FIELDS.includes(key));
  if (fields.length === 0) {
    throw new Error(`Name at least one of ${UPDATE_FIELDS.map((field) => `"${field}"`).join(', ')} to change`);
  }
  if (fields.includes('iso_path') && fields.length > 1) {
    throw new Error('"iso_path" changes a CD-ROM and the other fields a NIC; one device is changed per call');
  }
  const isoPath = textArg(args, 'iso_path', false);
  return {
    id,
    isoPath: isoPath === null ? null : plainPathArg(isoPath, 'iso_path', ISO_EXAMPLE),
    nicAttach: textArg(args, 'nic_attach', false),
    nicType: args['nic_type'] == null ? null : choiceArg(args, 'nic_type', VM_NIC_TYPES, 'E1000'),
    nicMac: macArg(args),
  };
}

function updateRequested(args: UpdateArgs): Record<string, string> {
  return {
    ...(args.isoPath === null ? {} : { iso_path: args.isoPath }),
    ...(args.nicAttach === null ? {} : { nic_attach: args.nicAttach }),
    ...(args.nicType === null ? {} : { nic_type: args.nicType }),
    ...(args.nicMac === null ? {} : { nic_mac: args.nicMac }),
  };
}

/** Under the middleware's own names; only what is asked for is sent, and TrueNAS keeps the rest. */
function updateAttributes(args: UpdateArgs): Record<string, string> {
  return {
    ...(args.isoPath === null ? {} : { path: args.isoPath }),
    ...(args.nicAttach === null ? {} : { nic_attach: args.nicAttach }),
    ...(args.nicType === null ? {} : { type: args.nicType }),
    ...(args.nicMac === null ? {} : { mac: args.nicMac }),
  };
}

function updateParams(args: UpdateArgs): CallParams<ApiSurface, 'vm.device.update'> {
  return [args.id, { attributes: updateAttributes(args) }];
}

/** The device, refused where it is not the kind the fields belong to or a sibling has the new path or MAC. */
async function updatable(ctx: ToolContext, args: UpdateArgs): Promise<ListedDevice> {
  const listed = await listedDevice(ctx, args.id);
  const [kind, noun] = args.isoPath === null ? ['NIC', 'a NIC'] : ['CDROM', 'a CD-ROM'];
  if (listed.device.dtype !== kind) {
    throw new Error(
      `Device ${args.id} is ${deviceWhat(listed.device)}, not ${noun}, which is what ` +
        `${Object.keys(updateRequested(args)).map((field) => `"${field}"`).join(', ')} changes. Nothing is changed.`,
    );
  }
  refuseDuplicate(
    listed.siblings.filter((device) => device.id !== args.id),
    { path: args.isoPath, mac: args.nicMac },
  );
  return listed;
}

function fieldChanges(args: UpdateArgs, device: VmDeviceRow): string {
  return Object.entries(updateAttributes(args))
    .map(([key, next]) => {
      const now = deviceText(device, key);
      if (now === null) return ` \`${key}\`: not set or not readable now; set to ${next}.`;
      return now === next ? ` \`${key}\`: already ${next}, so unchanged.` : ` \`${key}\`: ${now} → ${next}.`;
    })
    .join('');
}

/** An update stores the device's order again, which renumbers a machine where another device shares it. */
function sharedOrderSentence({ device, siblings }: ListedDevice): string {
  const tied = siblings.filter((other) => other.id !== device.id && other.order !== null && other.order === device.order);
  if (tied.length === 0) return '';
  return (
    ` ITS \`order\`, ${device.order}, IS ALSO THAT OF ${tied.map(deviceLabel).join(' and ')}: TrueNAS stores the ` +
    "device's order again with this change and may give the machine's other devices new ones to tell them apart " +
    '(unconfirmed), which can change what it boots first. `vm_devices` shows the orders afterwards.'
  );
}

function nicChangeSentence(args: UpdateArgs, device: VmDeviceRow): string {
  const card =
    args.nicType === null && args.nicMac === null
      ? ''
      : ' The guest then sees a different network card or address, so network settings or a DHCP reservation tied ' +
        'to the earlier one no longer match.';
  const driver = args.nicType === 'VIRTIO' ? ' A VIRTIO card works only with a virtio driver in the guest.' : '';
  const filters = recordOrNull(device.attributes)?.['trust_guest_rx_filters'];
  const trusted =
    args.nicAttach !== null && booleanOrNull(filters) === true
      ? ' The NIC trusts guest receive filters, which TrueNAS refuses on a bridge, so it refuses this change if ' +
        `"${args.nicAttach}" is one (unconfirmed).`
      : '';
  return `${card}${driver}${trusted}`;
}

function updateSummary(args: UpdateArgs, device: VmDeviceRow, machine: string): string {
  if (args.isoPath !== null) return `Change the image of ${deviceWhat(device)} on ${machine} to ${args.isoPath}`;
  const parts = [
    ...(args.nicAttach === null ? [] : [`interface ${args.nicAttach}`]),
    ...(args.nicType === null ? [] : [`model ${args.nicType}`]),
    ...(args.nicMac === null ? [] : [`MAC address ${args.nicMac}`]),
  ];
  return `Change ${deviceWhat(device)} on ${machine} to ${parts.join(', ')}`;
}

function updateConfirmed(args: UpdateArgs, device: VmDeviceRow): boolean | null {
  const wanted = updateAttributes(args);
  const got = Object.fromEntries(
    Object.keys(wanted).map((key) => [key, key === 'mac' ? deviceMac(device) : deviceText(device, key)]),
  );
  return agreement(wanted, got);
}

export const vmDeviceUpdate: MutatingTool = {
  name: 'vm_device_update',
  description:
    'Changes one CD-ROM or network interface of a virtual machine on a TrueNAS system. Two-phase: without a ' +
    'confirmation_token it returns a plan for user approval; with one it sends the change. `id` is the DEVICE\'S ' +
    '`id` as `vm_devices` reports it, NOT the machine\'s; only libvirt-backed machines have devices there. For a ' +
    'CD-ROM, `iso_path` swaps the image; TrueNAS stores no empty CD-ROM, so `vm_device_detach` is how one is ' +
    'ejected. For a NIC, `nic_attach` moves it to another host interface or bridge, which fixes a machine that ' +
    'will not start because its interface is gone, `nic_type` changes the emulated card and `nic_mac` the MAC ' +
    'address. ONLY THE FIELDS NAMED ARE SENT, and the rest of the device stays as it is. The plan names the ' +
    'device and its machine and states each field now and as requested. IT FAILS for a device id the system does ' +
    'not list, a field that does not belong to the device\'s kind, an interface the system does not list, an ' +
    'image it cannot read, and an image or MAC address another device of the same machine has. THE MACHINE IS ' +
    'NOT STARTED, STOPPED OR RESTARTED: the change applies at its next start, so a running guest keeps the old ' +
    'image or NIC until `vm_restart`, or `vm_stop` and `vm_start`, and the plan says which case it is. A disk is ' +
    'not changed here: `vm_device_detach` and `vm_device_add` replace one. `vm_device_order_set` changes the boot ' +
    'order. `destructiveness` is `reversible`: the same call with the earlier values puts them back.',
  resultGuidance:
    '`requested` is exactly what was asked for. `previous` is the device as listed immediately before the call, in ' +
    `the shape \`vm_devices\` reports; its values are what undo the change. ${DEVICE_ANSWER}`,
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'integer', description: "The device's numeric `id` as `vm_devices` reports it." },
      iso_path: { type: 'string', minLength: 1, description: `CD-ROM: the new image, e.g. "${ISO_EXAMPLE}".` },
      nic_attach: {
        type: 'string',
        minLength: 1,
        description: 'NIC: the host interface, by the `name` `network_interfaces` reports.',
      },
      nic_type: { type: 'string', enum: Object.keys(VM_NIC_TYPES), description: 'NIC: the emulated card.' },
      nic_mac: {
        type: 'string',
        pattern: VM_NIC_MAC.source,
        description: 'NIC: the MAC address, e.g. "00:a0:98:11:22:33".',
      },
    },
    required: ['id'],
  },
  requiredRole: Role.Full,
  mutating: true,
  destructiveness: 'reversible',
  // A device id means a different device on every system.
  singleSystem: true,
  normalizeArgs(rawArgs) {
    const args = parseUpdateArgs(rawArgs);
    return { id: args.id, ...updateRequested(args) };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const args = parseUpdateArgs(rawArgs);
    const listed = await updatable(ctx, args);
    const { device, vm } = listed;
    if (args.isoPath !== null) await checkIsoPath(ctx, args.isoPath);
    if (args.nicAttach !== null) await checkNicAttach(ctx, args.nicAttach);
    const reading = await readVm(ctx, vm);
    const machine = vmLabel(vm, reading);
    return [
      listingStep(
        `to report device ${args.id} as it was and check again that it is the right kind and that the change ` +
          'conflicts with no other device. The change is not sent if that fails or the list cannot be read.',
        `Check ${deviceWhat(device)} on ${machine} before changing it`,
      ),
      {
        method: 'vm.device.update',
        params: updateParams(args),
        description:
          `Change ${deviceLabel(device)} of ${machine}.${fieldChanges(args, device)} Only what is named here is ` +
          'sent; the rest of the device stays as it is, and nothing is deleted.' +
          (args.isoPath === null ? nicChangeSentence(args, device) : ISO_OWNER) +
          sharedOrderSentence(listed) +
          timingSentence(reading.state, HARDWARE),
        summary: `${updateSummary(args, device, machine)}${duringNextStart(reading.state)}`,
        kind: 'change',
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const args = parseUpdateArgs(rawArgs);
    const { device: previous } = await updatable(ctx, args);
    const answer: unknown = await firstValueFrom(ctx.system.client.api.call('vm.device.update', updateParams(args)));
    const device = recordOrNull(answer) === null ? null : readDevice(answer);
    return {
      device_id: args.id,
      requested: updateRequested(args),
      previous,
      device,
      confirmed: device === null ? null : updateConfirmed(args, device),
    };
  },
};

/* vm_device_detach */

function parseDetachArgs(args: Record<string, unknown>): number {
  refuseArgs(
    args,
    Object.keys(args).filter((key) => !['id', ...RESERVED_ARGS].includes(key)),
    'this tool only detaches a device and never deletes what backs it: `zvol`, `raw_file` and `force` are always ' +
      'sent as false, and no tool in this catalog deletes a zvol, a disk image or an ISO',
  );
  return requiredId(args['id'], DEVICE_IDS_FROM);
}

function detachParams(id: number): CallParams<ApiSurface, 'vm.device.delete'> {
  return [id, { zvol: false, raw_file: false, force: false }];
}

async function detachable(ctx: ToolContext, id: number): Promise<ListedDevice> {
  const listed = await listedDevice(ctx, id);
  if (!DETACHABLE.includes(listed.device.dtype)) {
    throw new Error(
      `Device ${id} is ${deviceWhat(listed.device)}, and this tool detaches only disks, CD-ROMs and NICs, which are ` +
        'the devices this catalog can describe and add. Nothing is changed.',
    );
  }
  return listed;
}

/** What detaching leaves behind and what would put the device back. */
function leftBehind(device: VmDeviceRow): { sentence: string; caution?: string } {
  if (device.dtype === 'NIC') {
    const mac = deviceMac(device);
    return {
      sentence:
        ' The machine loses this network interface. `vm_device_add` with kind NIC adds one again, with ' +
        `${mac === null ? 'a MAC address of its own, since this one\'s could not be read' : `\`nic_mac\` ${mac} to keep its address`}.`,
    };
  }
  const path = backing(device);
  const unread = ' WHAT BACKS IT COULD NOT BE READ, so what is left behind cannot be named; it is not deleted.';
  if (device.dtype === 'CDROM') {
    return {
      sentence:
        path === null
          ? unread
          : ` This ejects the image. The file ${path} STAYS on the system, and \`vm_device_add\` with kind CDROM ` +
            'attaches it again.',
    };
  }
  const zvol = zvolName(path);
  const kept = zvol === null ? path : `zvol ${zvol}`;
  const again =
    zvol === null
      ? ' NOTHING IN THIS CATALOG ATTACHES A DISK THAT IS A FILE AGAIN; the TrueNAS web interface does.'
      : ' `vm_device_add` with kind EXISTING_DISK attaches it again, as a new device with the default sector sizes, ' +
        'I/O type and serial number rather than this one\'s.';
  return {
    sentence: kept === null ? unread : ` The ${zvol === null ? `file ${path}` : `zvol "${zvol}"`} STAYS, with everything on it.${again}`,
    caution:
      kept === null
        ? 'The machine loses this disk'
        : `The machine loses this disk; its data stays in ${kept}`,
  };
}

export const vmDeviceDetach: MutatingTool = {
  name: 'vm_device_detach',
  description:
    'Detaches one disk, CD-ROM or network interface from a virtual machine on a TrueNAS system, AND DELETES NO ' +
    'STORAGE: the zvol, disk image or ISO behind it stays where it is. This is how an installer ISO is ejected, ' +
    'since TrueNAS stores no empty CD-ROM; `vm_device_update` swaps it for another. Two-phase: without a ' +
    'confirmation_token it returns a plan for user approval; with one it detaches the device. `id` is the ' +
    'DEVICE\'S `id` as `vm_devices` reports it, NOT the machine\'s; only libvirt-backed machines have devices ' +
    'there. The plan names the device, its machine, and the zvol or file left behind. `zvol`, `raw_file` and ' +
    '`force` are always sent as false, and a request to delete the storage is refused: NO TOOL HERE DELETES A ' +
    'ZVOL OR AN IMAGE FILE. THE MACHINE MUST BE STOPPED: TrueNAS refuses to detach from a running or suspended ' +
    'one, so the plan fails there and `vm_stop` comes first. It also fails for a device id the system does not ' +
    'list, and for a display device or USB or PCI passthrough, which are not detached here. `destructiveness` is ' +
    '`reversible`: `vm_device_add` attaches the same zvol, image or interface again, as a new device with a new ' +
    '`id` and default settings. It cannot attach a disk that is a file (`dtype` `RAW`); the web interface can.',
  resultGuidance:
    '`detached` is the device as listed immediately before the call, in the shape `vm_devices` reports: its ' +
    'values are what `vm_device_add` needs to attach it again. `left_in_place` is the path of the zvol, disk image ' +
    'or ISO that backed it, which was not deleted; it is null for a NIC and where the path could not be read. ' +
    '`call_result` is the boolean the call answered with, null where it answered something else. `still_listed` ' +
    'is whether a listing made immediately afterwards still has the device: TRUE IS NOT A SUCCESS, and null is a ' +
    'listing that failed, with `after_read_error` naming why.',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'integer', description: "The device's numeric `id` as `vm_devices` reports it." },
    },
    required: ['id'],
  },
  requiredRole: Role.Full,
  mutating: true,
  // The storage stays. A RAW disk cannot be attached again from here; the description says so.
  destructiveness: 'reversible',
  // A device id means a different device on every system.
  singleSystem: true,
  normalizeArgs(rawArgs) {
    return { id: parseDetachArgs(rawArgs) };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const id = parseDetachArgs(rawArgs);
    const { device, vm } = await detachable(ctx, id);
    const reading = await readVm(ctx, vm);
    const machine = vmLabel(vm, reading);
    if (reading.state === 'RUNNING' || reading.state === 'SUSPENDED') {
      throw new Error(
        `${deviceLabel(device)} cannot be detached now: ${machine} is ${reading.state}, and TrueNAS detaches a ` +
          'device only from a stopped machine. Stop it with `vm_stop` first. Nothing is changed.',
      );
    }
    const state =
      reading.state === null
        ? ' WHETHER THE MACHINE IS STOPPED COULD NOT BE READ, and TrueNAS refuses this call where it is running or suspended.'
        : ` The machine read as \`${reading.state}\` when this plan was made; TrueNAS refuses this call if it has been started since.`;
    const left = leftBehind(device);
    return [
      listingStep(
        `to report device ${id} as it was; it is not detached if it is not listed, is another kind of device or the ` +
          'list cannot be read. THIS SAME READ IS MADE AGAIN IMMEDIATELY AFTER THE CALL, to check that it is gone.',
        `Check ${deviceWhat(device)} on ${machine} before and after detaching it`,
      ),
      {
        method: 'vm.device.delete',
        params: detachParams(id),
        description:
          `Detach ${deviceLabel(device)} from ${machine}.${left.sentence} \`zvol\`, \`raw_file\` and \`force\` are ` +
          `sent as false, so NO STORAGE IS DELETED.${state}`,
        summary: `Detach ${deviceWhat(device)} from ${machine}`,
        ...optionalCaution(left.caution),
        kind: 'change',
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const id = parseDetachArgs(rawArgs);
    const { device, vm } = await detachable(ctx, id);
    const answer: unknown = await firstValueFrom(ctx.system.client.api.call('vm.device.delete', detachParams(id)));
    const after = await attemptDevices(ctx);
    return {
      device_id: id,
      vm_id: vm,
      detached: device,
      left_in_place: device.dtype === 'NIC' ? null : backing(device),
      call_result: booleanOrNull(answer),
      still_listed: after.devices === null ? null : after.devices.some((candidate) => candidate.id === id),
      after_read_error: after.error,
    };
  },
};
