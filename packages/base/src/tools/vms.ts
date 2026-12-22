import type { CallParams, JobParams } from '@truenas/api-client';
import { firstValueFrom } from 'rxjs';
import { Role } from '@/interfaces';
import { RESERVED_ARGS } from '@/catalog/reserved-args';
import {
  ApiSurface,
  MutatingTool,
  PlanStep,
  ReadOnlyTool,
  SystemHandle,
  ToolContext,
} from '@/catalog/tool';
import {
  agreement,
  booleanOrNull,
  bytesText,
  checkNewDatasetName,
  errorText,
  incusVms,
  isNotFound,
  numberOrNull,
  optionalCaution,
  plainPathArg,
  plural,
  recordOrNull,
  refuseArgs,
  textOrNull,
  WATCH_ERROR_GUIDANCE,
  watchJob,
} from '@/tools/common';
import {
  checkCpuModel,
  checkModelMode,
  cpuModelWord,
  GENERIC_CPU_CAUTION,
  guestCpuSentence,
  VM_CPU_MODES,
  type VmCpu,
  type VmCpuMode,
  vmCpuOf,
} from '@/tools/vm-cpu';
import { readVmMemoryFit, vmMemoryFitSentence } from '@/tools/vm-memory';

/*
 * `vm.*` is the libvirt stack, the current one on every supported version.
 * `virt.*` carries legacy incus VMs on v25.10 only (`incusVms`), so the read
 * tools read both and tag each row. Rows are mapped through an allowlist: a
 * `virt.instance` row carries the whole raw incus config and environment, a
 * `vm.query` row every device.
 */

export type VmSource = 'vm' | 'virt_instance';

interface VmFailure {
  source: VmSource;
  error: string;
}

interface Attempt<T> {
  value: T | null;
  failure: VmFailure | null;
}

/**
 * One stack's read, with a failure caught and returned. The thunk keeps a
 * synchronous throw inside the `try`. Neither stack is primary, so neither
 * read may fail the tool.
 */
async function attempt<T>(source: VmSource, read: () => Promise<T>): Promise<Attempt<T>> {
  try {
    return { value: await read(), failure: null };
  } catch (reason) {
    return { value: null, failure: { source, error: errorText(reason) } };
  }
}

const BYTES_PER_MIB = 1024 * 1024;

// Derived from the client so a renamed field fails the build instead of
// silently reading null. Values are still read through the guards.
type VmEntry = ApiSurface['call']['vm.query']['entity'];
type VirtInstanceEntry = ApiSurface['call']['virt.instance.query']['entity'];

export interface VmRow extends VmCpu {
  source: VmSource;
  id: string | number | null;
  name: string | null;
  state: string | null;
  domain_state: string | null;
  vcpus: number | null;
  cpu_set: string | null;
  memory_bytes: number | null;
  min_memory_bytes: number | null;
  autostart: boolean | null;
}

/**
 * A libvirt VM's vCPU total: sockets × cores × threads, which is what the
 * guest sees (`vcpus` alone is only the sockets). Null unless all three are
 * readable; a missing component is not defaulted to 1.
 */
function totalVcpus(sockets: unknown, cores: unknown, threads: unknown): number | null {
  const values = [numberOrNull(sockets), numberOrNull(cores), numberOrNull(threads)];
  if (values.some((value) => value === null)) return null;
  return (values as number[]).reduce((product, value) => product * value, 1);
}

/**
 * `memory` and `min_memory` are MiB on this stack (TrueNAS's documented unit,
 * not in the client's types; unconfirmed) and converted to bytes to match the
 * virt stack.
 */
function fromVmStack(entry: VmEntry): VmRow {
  // Typed non-null, but a missing `status` must give null states, not throw.
  const status = (recordOrNull(entry.status) ?? {}) as Partial<VmEntry['status']>;
  const memory = numberOrNull(entry.memory);
  const minMemory = numberOrNull(entry.min_memory);
  return {
    source: 'vm',
    id: numberOrNull(entry.id),
    name: textOrNull(entry.name),
    // The middleware's and libvirt's vocabularies, kept apart.
    state: textOrNull(status.state),
    domain_state: textOrNull(status.domain_state),
    vcpus: totalVcpus(entry.vcpus, entry.cores, entry.threads),
    // Not filled from `cpuset`: `cpu_set` means "a set was given instead of a
    // count", and here the count is always stated.
    cpu_set: null,
    ...vmCpuOf(entry),
    memory_bytes: memory === null ? null : memory * BYTES_PER_MIB,
    min_memory_bytes: minMemory === null ? null : minMemory * BYTES_PER_MIB,
    autostart: booleanOrNull(entry.autostart),
  };
}

/**
 * `cpu` is either a count (`"4"`) or a pinned host CPU set (`"0-3"`); a set
 * goes to `cpu_set` verbatim and is not counted. `memory` is already bytes.
 */
function fromVirtStack(entry: VirtInstanceEntry): VmRow {
  const cpu = textOrNull(entry.cpu);
  const plainCount = cpu !== null && /^\d+$/.test(cpu) ? Number(cpu) : null;
  return {
    source: 'virt_instance',
    id: textOrNull(entry.id),
    name: textOrNull(entry.name),
    state: textOrNull(entry.status),
    domain_state: null,
    vcpus: plainCount,
    cpu_set: plainCount === null ? cpu : null,
    cpu_mode: null,
    cpu_model: null,
    cpu_model_reported: null,
    memory_bytes: numberOrNull(entry.memory),
    min_memory_bytes: null,
    autostart: booleanOrNull(entry.autostart),
  };
}

const VMS_LIST_GUIDANCE =
  '`cpu_mode` and `cpu_model` are the CPU a `vm` entry\'s guest is given, as stored; a running machine keeps the ' +
  'one it started with until its next start. `HOST-PASSTHROUGH` is the system\'s own CPU, `HOST-MODEL` one ' +
  'modelled on it, and `CUSTOM` the model `cpu_model` names. `cpu_model_reported` splits a null `cpu_model`: TRUE ' +
  'IS A MACHINE WITH NO MODEL SET, which under `CUSTOM` is a basic generic CPU (`qemu64` on x86) that some ' +
  'current operating systems will not boot on, and FALSE is a model that could not be read. `vm_update` changes ' +
  'both. All three are null on `virt_instance`, whose stack has no such fields. NO field beyond those named ' +
  'here and in the description is returned, whatever a later TrueNAS release adds to either record.';

export const vmsList: ReadOnlyTool = {
  name: 'vms_list',
  description:
    'Virtual machines configured on a TrueNAS system, with the state each is ' +
    'in and the CPU and memory it has been given. Two stacks are read: ' +
    '`source` is `vm` for libvirt VMs, the current stack, and `virt_instance` ' +
    'for legacy incus VMs from TrueNAS 25.04.0 or 25.04.1, which only 25.10 ' +
    'still carries; 27 and later have none. `vm` entries are listed ' +
    'first. `id` is the identifier that stack uses — a number ' +
    'on `vm`, a string on `virt_instance` — and is null where the system ' +
    'reported none; it is unique only within its own `source`, so two entries ' +
    'may share a `name` or an `id` while being different machines. `state` is ' +
    "the state word the system itself used: on `virt_instance` one of " +
    '`RUNNING`, `STOPPED`, `STARTING`, `STOPPING`, `FROZEN`, `FREEZING`, ' +
    '`THAWED`, `ABORTING`, `ERROR` or `UNKNOWN`, so A STOPPED VM AND A FAILED ' +
    'ONE ARE DIFFERENT WORDS THERE. On `vm` the vocabulary is the ' +
    "middleware's own and is narrower — a VM that is not running commonly " +
    'reads `STOPPED` whether it was shut down or died — and `domain_state` is ' +
    "beside it carrying libvirt's own state for the same machine, where " +
    '`CRASHED` or `SHUTOFF` is what separates the two cases. `domain_state` is ' +
    'null on `virt_instance`, which has no such second state, and null on `vm` ' +
    'where the system reported none. NEITHER STATE IS TRANSLATED OR COMPARED ' +
    'ACROSS THE TWO STACKS: the words come from different systems and this ' +
    'tool reports them as they arrived. `vcpus` is the total number of virtual ' +
    'CPUs allocated. On `vm` that is the product of the virtual sockets, cores ' +
    'and threads TrueNAS stores separately, which is what the guest sees, and ' +
    'is null where the system did not report all three. On `virt_instance` it ' +
    'is the CPU allocation where that is a plain count, and NULL WHERE THE ' +
    'INSTANCE IS PINNED TO A SET OF HOST CPUS INSTEAD — `cpu_set` then carries ' +
    'that set verbatim, as the system spelled it (`0-3`, `1,3`), and the ' +
    'number of CPUs it comes to is not counted here. `cpu_set` is null on `vm` ' +
    'and null wherever `vcpus` is a count. `cpu_mode` and `cpu_model` are the ' +
    'CPU a `vm` guest is given; `cpu_model_reported` true is a null model meaning none set. `memory_bytes` is the memory the VM ' +
    'is allocated, IN BYTES ON BOTH STACKS: the `vm` stack stores this figure ' +
    'in MiB and it is converted here, so the two are directly comparable. ' +
    '`min_memory_bytes` is the floor of a memory range where one is set — the ' +
    'VM is guaranteed that much and may be given up to `memory_bytes` — and is ' +
    'null on `virt_instance`, which has no such floor, and null on a `vm` ' +
    'entry with no range set, where `memory_bytes` is simply what the VM has. ' +
    'Every one of these fields is null where the system reported no value this ' +
    'tool could read, which is never the same as a VM configured with none. ' +
    '`autostart` is whether the VM starts with the system. AN EMPTY `vms` ' +
    'LIST WITH AN EMPTY `failures` LIST IS A SYSTEM WITH NO VIRTUAL MACHINES ' +
    'CONFIGURED IN EITHER STACK. `failures` names each stack that could not be ' +
    'read at all, as `source` and the `error` the system gave, and WHILE IT IS ' +
    'NOT EMPTY THE LIST IS INCOMPLETE — a system whose VMs all live in the ' +
    'stack that failed reports no VMs and a failure, which is not a system ' +
    'without any. A system with no incus method has no incus stack, which is ' +
    'not a failure. This tool reports only virtual machines: containers are ' +
    '`container_list` and applications are ' +
    "`apps_list`. A VM's log output is `vm_logs`, which reads one machine on " +
    'the `vm` stack. This does not report a VM\'s disks, network interfaces, ' +
    'display or passthrough devices, which are `vm_devices` and are likewise ' +
    'only reported for the `vm` stack, and it does not create, start, stop or ' +
    'change one.',
  resultGuidance: VMS_LIST_GUIDANCE,
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    const [vms, instances] = await Promise.all([
      attempt('vm', () => firstValueFrom(system.client.api.query('vm.query'))),
      attempt('virt_instance', () => incusVms(system)),
    ]);

    const failures: VmFailure[] = [];
    if (vms.failure !== null) failures.push(vms.failure);
    if (instances.failure !== null) failures.push(instances.failure);

    return {
      vms: [...(vms.value ?? []).map(fromVmStack), ...(instances.value ?? []).map(fromVirtStack)],
      failures,
    };
  },
};

/*
 * vm_logs: only the libvirt stack has a log endpoint (`vm.log_file_path`, a
 * path only); the bytes come through `SystemHandle.files`. Nothing thrown here
 * quotes a log line, since error messages reach the audit trail. `log_error`
 * is safe to return because `errorText` reads `message`, never `cause`, which
 * is where the content reader keeps the token-bearing download URL.
 */

const DEFAULT_LOG_LINES = 100;
const MAX_LOG_LINES = 1000;

/** Where libvirt's QEMU driver writes each domain's log, named after the domain. */
const LIBVIRT_LOG_DIR = '/var/log/libvirt/qemu';

/**
 * There is no "file not there yet" state for a path the system named: absent
 * and unreadable are both `UNREADABLE`, as the reader does not say which. The
 * uuid path is stat'ed first, so its absence is `NO_LOG_PATH`.
 */
type VmLogStatus = 'READ' | 'NO_LOG_PATH' | 'UNREADABLE';

interface VmLog {
  source: 'vm';
  id: number;
  name: string | null;
  log_path: string | null;
  log_status: VmLogStatus;
  log_error: string | null;
  requested_lines: number;
  lines: string[];
  truncated: boolean;
}

/**
 * Strict: an unreadable or out-of-range bound is an error, not the default or
 * a clamp, since a quietly smaller answer looks like a shorter log.
 */
function requestedLines(raw: unknown): number {
  if (raw == null) return DEFAULT_LOG_LINES;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > MAX_LOG_LINES) {
    throw new Error(`"lines" must be a whole number between 1 and ${MAX_LOG_LINES}`);
  }
  return raw;
}

/** A name or numeric id, as text; matched against both name and id. */
export function requestedVm(raw: unknown): string {
  if (typeof raw === 'number' && Number.isInteger(raw)) return String(raw);
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new Error('"vm" must be the name of a virtual machine, or its numeric id');
  }
  return raw;
}

function matchesVm(row: VmRow, selector: string): boolean {
  return row.name === selector || (row.id !== null && String(row.id) === selector);
}

function describeMatch(row: VmRow): string {
  return `${row.name ?? 'an unnamed VM'} (id ${row.id === null ? 'unknown' : String(row.id)})`;
}

/** A libvirt VM's row, and the uuid its domain is named by where it can go in a file name. */
interface LibvirtVm {
  row: VmRow;
  uuid: string | null;
}

/** Null for anything but a non-empty string with no `/` or NUL, so it cannot leave a directory. */
function fileNameUuid(raw: unknown): string | null {
  const uuid = textOrNull(raw);
  return uuid === null || /[/\0]/.test(uuid) ? null : uuid;
}

/**
 * Fatal on failure, unlike `vms_list`: an unread list is not evidence the VM
 * does not exist.
 */
async function libvirtVms(system: SystemHandle, selector: string): Promise<LibvirtVm[]> {
  try {
    const rows = await firstValueFrom(system.client.api.query('vm.query'));
    return rows.map((entry) => ({ row: fromVmStack(entry), uuid: fileNameUuid(entry.uuid) }));
  } catch (reason) {
    throw new Error(
      `The virtual machines on this system could not be listed, so "${selector}" could not be ` +
        `found: ${errorText(reason)}`,
      { cause: reason },
    );
  }
}

/**
 * Whether the name is a legacy incus VM instead; read only after the libvirt
 * stack found no match. Its failure is reported in the not-found message.
 */
async function incusMatch(
  system: SystemHandle,
  selector: string,
): Promise<Attempt<VmRow | undefined>> {
  const read = await attempt('virt_instance', () => incusVms(system));
  return {
    value: (read.value ?? []).map(fromVirtStack).find((row) => matchesVm(row, selector)),
    failure: read.failure,
  };
}

/** What a tool over one libvirt VM says where the machine it matched cannot be used. */
export interface LibvirtVmWords {
  /** Why a legacy incus VM is refused, after `"<name>" is a legacy incus-backed VM, and `. */
  incus: string;
  /** Why a VM with no id is refused, after `… matching "<name>", and `. */
  noId: string;
}

/**
 * The one libvirt VM `selector` names, by name or id. A selector matching
 * nothing, several machines, an incus VM, or a machine with no id is an error;
 * an unread list is not evidence the VM does not exist.
 */
export async function oneLibvirtVm(
  system: SystemHandle,
  selector: string,
  words: LibvirtVmWords,
): Promise<{ id: number; row: VmRow; uuid: string | null }> {
  const matches = (await libvirtVms(system, selector)).filter((vm) => matchesVm(vm.row, selector));
  if (matches.length === 0) {
    const other = await incusMatch(system, selector);
    if (other.value !== undefined) {
      throw new Error(`"${selector}" is a legacy incus-backed VM, and ${words.incus}`);
    }
    throw new Error(
      `No libvirt-backed virtual machine matching "${selector}" exists on this system` +
        (other.failure === null
          ? ''
          : `, and the incus stack could not be read to say whether it holds one: ${other.failure.error}`),
    );
  }
  if (matches.length > 1) {
    throw new Error(
      `"${selector}" matches ${matches.length} virtual machines on this system — ` +
        `${matches.map((vm) => describeMatch(vm.row)).join(', ')}. Ask again with the id of the one ` +
        'you mean.',
    );
  }
  const { row, uuid } = matches[0];
  // A name-only match with no id: every per-VM method takes the id.
  if (typeof row.id !== 'number') {
    throw new Error(
      `The system reported no id for the virtual machine matching "${selector}", and ${words.noId}`,
    );
  }
  return { id: row.id, row, uuid };
}

/**
 * The libvirt VM whose id is `id`, found by the row's id alone, so a machine
 * only named like the id is never it. An unread list is fatal.
 */
export async function libvirtVmById(system: SystemHandle, id: number): Promise<{ id: number; row: VmRow }> {
  const found = (await libvirtVms(system, String(id))).find((candidate) => candidate.row.id === id);
  if (found === undefined) {
    throw new Error(`No libvirt-backed virtual machine has id ${id} on this system`);
  }
  return { id, row: found.row };
}

async function logFilePath(
  system: SystemHandle,
  id: number,
  selector: string,
): Promise<string | null> {
  try {
    return textOrNull(await firstValueFrom(system.client.api.call('vm.log_file_path', [id])));
  } catch (reason) {
    throw new Error(
      `The log file path for "${selector}" could not be read: ${errorText(reason)}`,
      { cause: reason },
    );
  }
}

/** A log file to read, and why it cannot be where that is already known. */
interface LogFile {
  path: string;
  error: string | null;
}

/**
 * The log libvirt writes for a domain named by `uuid`, as TrueNAS 26 and
 * later name them, where `vm.log_file_path` checks a path named by id and name
 * that is never written (unconfirmed on a live system). Null where there is no
 * uuid or `filesystem.stat` says the file is absent; any other stat failure is
 * the path with its error.
 */
async function uuidLogFile(system: SystemHandle, uuid: string | null): Promise<LogFile | null> {
  if (uuid === null) return null;
  const path = `${LIBVIRT_LOG_DIR}/${uuid}.log`;
  try {
    await firstValueFrom(system.client.api.call('filesystem.stat', [path]));
    return { path, error: null };
  } catch (reason) {
    return isNotFound(reason) ? null : { path, error: errorText(reason) };
  }
}

const VM_LOGS_GUIDANCE =
  '`log_status` says how far the read got, and ONLY `READ` MEANS AN EMPTY `lines` IS SOMETHING THE VM DID. ' +
  '`log_path` is the file read or tried, and is null exactly when `log_status` is `NO_LOG_PATH`. It is the ' +
  'path the system named (`vm.log_file_path`, which TrueNAS 25.10 answers) or, where it named none, ' +
  "`/var/log/libvirt/qemu/<uuid>.log`: libvirt's own log for the domain, which TrueNAS 26 and later name by " +
  "the machine's uuid (unconfirmed on a live system). `READ` is that file read, with `lines` holding what it " +
  'had, OLDEST FIRST, so the newest line is the last element. An empty `lines` there means no whole line was ' +
  'in what was read, which is an empty log where `truncated` is false and, where it is true, a window that ' +
  "held no line end — a line longer than the reader's byte ceiling, or a file that changed size while it was " +
  'being read, among others. THEY ARE THE LAST LINES OF THE FILE ON A BEST EFFORT: reaching the end depends ' +
  'on the size the system reports for the file, and a log written to while it is read can yield lines from ' +
  'further forward instead. `truncated` is true whenever what came back is not the whole log — more lines ' +
  'than the bound, or content skipped to reach the end — and does not say WHICH end was missed. ' +
  '`requested_lines` is the bound applied. `NO_LOG_PATH` is a system naming no log file for this VM and no ' +
  'file at the uuid path either, or a machine with no uuid usable in a path. IT DOES NOT SAY WHY: a machine ' +
  'never started, a log libvirt keeps somewhere else and a log removed since are not told apart. ' +
  '`UNREADABLE` is a file named or found that could not be read, or a uuid path whose existence could not be ' +
  'checked, with `log_error` carrying what the system said. A FILE THE SYSTEM NAMED THAT IS NOT THERE IS ' +
  '`UNREADABLE` TOO: the error name that would separate the two is not carried through, so `log_error` is ' +
  'the only way to tell. `lines` is empty and `truncated` false under both of those states, and `log_error` ' +
  "is null under every state but `UNREADABLE`. `id` is the machine's numeric id on this stack and `name` " +
  'the name it is configured under, or null where the system reported none — both the machine this matched, ' +
  'as `vms_list` reports them. `source` is always `vm`. NO field beyond those named here is returned.';

export const vmLogs: ReadOnlyTool = {
  name: 'vm_logs',
  description:
    'The recent log output of one virtual machine — the last lines of its log ' +
    'file. `vm` names the machine: its name, or its numeric id. ONLY THE ' +
    'LIBVIRT-BACKED VMs HAVE A LOG HERE, the ones `vms_list` reports with ' +
    '`source` `vm`. A legacy incus-backed VM on v25.10 — `source` ' +
    '`virt_instance` — HAS NO LOG THIS API CAN RETRIEVE, so naming one is an ' +
    'error saying so rather than an empty log. A name matching no virtual ' +
    'machine, or more than one, is an error rather than a guess, as is a ' +
    'stack that could not be listed or a system that could not be asked where ' +
    'the log lives. `lines` is the most lines to return: 100 by default, 1000 ' +
    'at most, and a value outside that range is an error rather than a quietly ' +
    'smaller answer. The lines are the end of the file on a best effort, so a ' +
    'caller watching a live problem should read again rather than treat one ' +
    'answer as final. Where the system names no log file — every VM on ' +
    'TrueNAS 26 and later — this looks for the one libvirt writes under the ' +
    "machine's uuid (unconfirmed on a live system). `log_status` says how far " +
    'the read got: `READ`, `NO_LOG_PATH` (no log file named or found, which ' +
    'does not say why) or `UNREADABLE`, and only `READ` means an empty ' +
    '`lines` is something the VM did. This tool reads recorded log output ' +
    'and nothing else. It is NOT the serial console, which is ' +
    '`vm_console_read`; it does not report an application\'s ' +
    'container logs, which are `app_logs`, and it does not start, stop ' +
    'or change a VM.',
  resultGuidance: VM_LOGS_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      vm: {
        // `oneOf`, not a type array: several provider APIs reject the latter.
        oneOf: [{ type: 'string' }, { type: 'integer' }],
        description:
          'The virtual machine to read, by name or by numeric id, as ' +
          '`vms_list` reports them for `source` `vm`.',
      },
      lines: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_LOG_LINES,
        description:
          `The most log lines to return, newest last. Omitted, ${DEFAULT_LOG_LINES}.`,
      },
    },
    required: ['vm'],
  },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }, args) {
    const wanted = requestedLines(args['lines']);
    const selector = requestedVm(args['vm']);
    const files = system.files;
    if (files === undefined) {
      throw new Error(
        'This deployment cannot read file content from a system, so no VM log can be ' +
          'retrieved. `vm_logs` reads the log file through the content reader the adapter ' +
          'supplies when it connects a system; without one there is no way to reach it.',
      );
    }

    const { id, row: target, uuid } = await oneLibvirtVm(system, selector, {
      incus:
        'TrueNAS keeps no log this API can retrieve for that stack. Only the libvirt-backed ' +
        'virtual machines `vms_list` reports with `source` `vm` have one.',
      noId: 'its log file can only be located by id.',
    });
    const answer = (
      log_path: string | null,
      log_status: VmLogStatus,
      lines: string[],
      truncated: boolean,
      log_error: string | null = null,
    ): VmLog => ({
      source: 'vm',
      id,
      name: target.name,
      log_path,
      log_status,
      log_error,
      requested_lines: wanted,
      lines,
      truncated,
    });

    // The uuid path is looked for only where the system named none, so 25.10's
    // answer is read as before.
    const named = await logFilePath(system, id, selector);
    const log = named === null ? await uuidLogFile(system, uuid) : { path: named, error: null };
    if (log === null) return answer(null, 'NO_LOG_PATH', [], false);
    if (log.error !== null) return answer(log.path, 'UNREADABLE', [], false, log.error);
    try {
      const tail = await files.readTail(log.path, wanted);
      return answer(log.path, 'READ', tail.lines, tail.truncated);
    } catch (reason) {
      // Reported, not raised: for a named path the commonest cause is a VM
      // that has not logged yet, which is an answer about the machine.
      return answer(log.path, 'UNREADABLE', [], false, errorText(reason));
    }
  },
};

/*
 * vm_devices: libvirt stack only (incus devices live in the `virt.instance`
 * record, which is not forwarded). Each `dtype` has its own allowlist rather
 * than one flattened row. A null `attributes` for an unmapped `dtype` is
 * expected: the client already declares `ISCSI_DISK` on the device event
 * shape but not on what `vm.device.query` answers.
 */

type VmDeviceEntry = ApiSurface['call']['vm.device.query']['entity'];

type VmDeviceAttributes = VmDeviceEntry['attributes'];

// Derived, not named: generated interface suffixes (`$1`, `$2`) change between
// releases, and this still checks the field names.
type AttributesOf<D extends VmDeviceAttributes['dtype']> = Partial<
  Extract<VmDeviceAttributes, { dtype: D }>
>;

interface CdromAttributes {
  path: string | null;
}

/**
 * The console's `password` is never reported, in any form: it is a credential
 * typed as a plain string, and results reach the model and transcript.
 */
interface DisplayAttributes {
  type: string | null;
  bind: string | null;
  port: number | null;
  web_port: number | null;
  web: boolean | null;
  resolution: string | null;
}

interface NicAttributes {
  type: string | null;
  nic_attach: string | null;
  mac: string | null;
  trust_guest_rx_filters: boolean | null;
}

interface PciAttributes {
  pptdev: string | null;
}

/** Fields RAW and DISK share; `type` is the emulated controller, not `dtype`. */
interface DiskFileAttributes {
  type: string | null;
  logical_sectorsize: number | null;
  physical_sectorsize: number | null;
  iotype: string | null;
  serial: string | null;
}

interface RawAttributes extends DiskFileAttributes {
  path: string | null;
  exists: boolean | null;
  boot: boolean | null;
  size: number | null;
}

interface DiskAttributes extends DiskFileAttributes {
  path: string | null;
  create_zvol: boolean | null;
  zvol_name: string | null;
  zvol_volsize: number | null;
}

type UsbIdentifiers = NonNullable<AttributesOf<'USB'>['usb']>;

interface UsbAttributes {
  controller_type: string | null;
  device: string | null;
  vendor_id: string | null;
  product_id: string | null;
}

type DeviceAttributes =
  | CdromAttributes
  | DisplayAttributes
  | NicAttributes
  | PciAttributes
  | RawAttributes
  | DiskAttributes
  | UsbAttributes;

export interface VmDeviceRow {
  id: number | null;
  vm: number | null;
  order: number | null;
  dtype: string | null;
  attributes: DeviceAttributes | null;
}

function diskFileAttributes(held: AttributesOf<'RAW'> | AttributesOf<'DISK'>): DiskFileAttributes {
  return {
    type: textOrNull(held.type),
    logical_sectorsize: numberOrNull(held.logical_sectorsize),
    physical_sectorsize: numberOrNull(held.physical_sectorsize),
    iotype: textOrNull(held.iotype),
    serial: textOrNull(held.serial),
  };
}

/**
 * Null for an unmapped `dtype`. Each arm's `satisfies` keeps the allowlists
 * separate: returned into the bare union, another kind's field would compile.
 */
function readAttributes(dtype: string, held: Record<string, unknown>): DeviceAttributes | null {
  switch (dtype) {
    case 'CDROM': {
      const cdrom = held as AttributesOf<'CDROM'>;
      return { path: textOrNull(cdrom.path) } satisfies CdromAttributes;
    }
    case 'DISPLAY': {
      const display = held as AttributesOf<'DISPLAY'>;
      return {
        type: textOrNull(display.type),
        bind: textOrNull(display.bind),
        port: numberOrNull(display.port),
        web_port: numberOrNull(display.web_port),
        web: booleanOrNull(display.web),
        resolution: textOrNull(display.resolution),
      } satisfies DisplayAttributes;
    }
    case 'NIC': {
      const nic = held as AttributesOf<'NIC'>;
      return {
        type: textOrNull(nic.type),
        nic_attach: textOrNull(nic.nic_attach),
        mac: textOrNull(nic.mac),
        trust_guest_rx_filters: booleanOrNull(nic.trust_guest_rx_filters),
      } satisfies NicAttributes;
    }
    case 'PCI': {
      const pci = held as AttributesOf<'PCI'>;
      return { pptdev: textOrNull(pci.pptdev) } satisfies PciAttributes;
    }
    case 'RAW': {
      const raw = held as AttributesOf<'RAW'>;
      return {
        ...diskFileAttributes(raw),
        path: textOrNull(raw.path),
        exists: booleanOrNull(raw.exists),
        boot: booleanOrNull(raw.boot),
        size: numberOrNull(raw.size),
      } satisfies RawAttributes;
    }
    case 'DISK': {
      const disk = held as AttributesOf<'DISK'>;
      return {
        ...diskFileAttributes(disk),
        path: textOrNull(disk.path),
        create_zvol: booleanOrNull(disk.create_zvol),
        zvol_name: textOrNull(disk.zvol_name),
        zvol_volsize: numberOrNull(disk.zvol_volsize),
      } satisfies DiskAttributes;
    }
    case 'USB': {
      const usb = held as AttributesOf<'USB'>;
      // Typed as a partial so a renamed key fails the build.
      const identifiers = (recordOrNull(usb.usb) ?? {}) as Partial<UsbIdentifiers>;
      return {
        controller_type: textOrNull(usb.controller_type),
        device: textOrNull(usb.device),
        vendor_id: textOrNull(identifiers.vendor_id),
        product_id: textOrNull(identifiers.product_id),
      } satisfies UsbAttributes;
    }
    default:
      return null;
  }
}

/**
 * An unreadable row is still listed as nulls: dropping it would claim the VM
 * lacks a device, which is what a caller debugging a failed start looks for.
 */
export function readDevice(entry: unknown): VmDeviceRow {
  const row = (recordOrNull(entry) ?? {}) as Partial<VmDeviceEntry>;
  const held = recordOrNull(row.attributes) ?? {};
  const dtype = textOrNull(held['dtype']);
  return {
    id: numberOrNull(row.id),
    vm: numberOrNull(row.vm),
    order: numberOrNull(row.order),
    dtype,
    attributes: dtype === null ? null : readAttributes(dtype, held),
  };
}

const DEVICES_UNREAD = 'The virtual machine devices could not be listed: ';

const NOT_A_DEVICE_LIST = 'the system answered with something other than a list of devices';

export const vmDevices: ReadOnlyTool = {
  name: 'vm_devices',
  description:
    'The virtual hardware attached to each virtual machine on a TrueNAS ' +
    'system: disks, CD-ROMs, network interfaces, display devices, and USB and ' +
    'PCI hardware passed through from the host. `vms_list` reports what a VM ' +
    'has been given — its state, its CPUs, its memory — and nothing about what ' +
    'is attached to it, which is what this answers. ONE DEVICE PER ENTRY, ' +
    'ACROSS EVERY VM ON THE SYSTEM: this is not grouped by machine, and `vm` ' +
    'is the numeric id of the machine the device belongs to, WHICH IS THE `id` ' +
    "`vms_list` REPORTS FOR AN ENTRY WHOSE `source` IS `vm` — that is how a " +
    'device is attributed to a machine, and there is no other join. `vm` is ' +
    'null where the system reported no id this tool could read, and such a ' +
    'device cannot be attributed to any machine. ONLY THE LIBVIRT-BACKED ' +
    'VMs HAVE DEVICES HERE, the ones `vms_list` reports with `source` `vm`. ' +
    'For the legacy incus-backed VMs v25.10 carries — `source` `virt_instance` ' +
    '— THIS TOOL REPORTS NO DEVICE, because the devices of ' +
    'those machines are not on this API surface at all. An empty result on a ' +
    'system whose VMs are all incus-backed is that, and not a fleet of ' +
    'machines with no hardware attached. `id` is the device\'s own identifier ' +
    'and `order` the position TrueNAS attaches it in, both null where the ' +
    'system reported none this tool could read. `dtype` IS WHAT KIND OF DEVICE ' +
    'IT IS and decides which fields `attributes` carries: `DISK` and `RAW` are ' +
    'disks, `CDROM` an image, `NIC` a network interface, `DISPLAY` the ' +
    'graphical console, `PCI` and `USB` host hardware passed through. EACH ' +
    'KIND IS REPORTED THROUGH ITS OWN SET OF FIELDS, and a name two kinds ' +
    'share MEANS WHATEVER THAT KIND\'S OWN ENTRY BELOW SAYS IT MEANS — `type` ' +
    'is on four of them and is the emulated network card on `NIC`, the ' +
    'display protocol on `DISPLAY`, and the emulated disk controller on `DISK` ' +
    'and `RAW` — so read `dtype` before reading `attributes`. For ' +
    '`DISK`: `path` is what backs it, `zvol_name` and `zvol_volsize` the zvol ' +
    'where one does, `create_zvol` whether TrueNAS made that zvol itself. For ' +
    '`RAW`: `path` is the image file, `exists` whether the system says that ' +
    'file is there, `boot` whether the VM boots from it, `size` how big it is. ' +
    'Both also carry `type`, the emulated controller (`AHCI`, `VIRTIO`), which ' +
    'IS NOT `dtype`; `logical_sectorsize` and `physical_sectorsize`, which the ' +
    'API declares as 512 or 4096; `iotype`; and `serial`, the serial number ' +
    'the guest sees. NO UNIT IS ASSERTED FOR `size` OR `zvol_volsize`: this API ' +
    'declares them as bare numbers, nothing in it states what they count, and ' +
    'they are reported under the names the system uses and must not be ' +
    'converted. For `CDROM`: `path` is the image. For `NIC`: `nic_attach` is ' +
    'the host interface or bridge it is attached to — A NIC WHOSE ' +
    '`nic_attach` NAMES AN INTERFACE `network_interfaces` DOES NOT LIST IS A ' +
    'COMMON REASON A VM WILL NOT START — `mac` its MAC address, `type` the ' +
    'emulated card (`E1000`, `VIRTIO`), `trust_guest_rx_filters` whether the ' +
    'guest may set receive filters. For `DISPLAY`: `type` is `SPICE` or `VNC`, ' +
    '`bind` the address the console listens on, `port` and `web_port` where, ' +
    '`web` whether the browser console is offered, `resolution` the configured ' +
    'size. THE CONSOLE PASSWORD IS NOT REPORTED IN ANY FORM, not even as ' +
    'whether one is set, and this tool gives no way to reach a running ' +
    'console. For `PCI`: `pptdev` is the host device passed through. For ' +
    '`USB`: `device` is the host device, `vendor_id` and `product_id` identify ' +
    'it, `controller_type` is the emulated USB controller. `attributes` IS ' +
    'NULL WHERE `dtype` IS A KIND THIS TOOL HAS NO MAPPING FOR — TrueNAS ' +
    'already defines at least one more kind (`ISCSI_DISK`) elsewhere than the ' +
    'ones this query answers with — SO A NULL `attributes` BESIDE A NON-NULL ' +
    '`dtype` IS A DEVICE THAT IS THERE AND CONFIGURED, whose configuration ' +
    'this tool does not read, and never a device with nothing configured. ' +
    '`attributes` and `dtype` are BOTH null where the device\'s configuration ' +
    'could not be read at all; such a row is still listed rather than dropped, ' +
    'because a shorter list would say the machine does not have that device, ' +
    'which is the wrong answer to give about a VM that will not start. ' +
    'Every field is null where the system reported no value this tool could ' +
    'read, AND FOR NEARLY ALL OF THEM THAT IS ALSO WHAT THE DEVICE ITSELF ' +
    'RECORDS WHEN NOTHING IS CONFIGURED — this API declares almost every field ' +
    'of every kind optional or nullable — SO THIS TOOL DOES NOT SEPARATE THE ' +
    'TWO: a null `nic_attach` is a NIC attached to no interface, or one whose ' +
    'attachment could not be read, and nothing here says which. FOUR FIELDS ' +
    'ARE THE EXCEPTION, because the API declares them present and non-null on ' +
    'their kind: `dtype`, a `CDROM` `path`, a `PCI` `pptdev` and a `RAW` ' +
    '`path`. A null in one of those is a value that did not reach this tool as ' +
    'something it could read — WHICH INCLUDES ONE THE SYSTEM SENT AS EMPTY ' +
    'TEXT, and this surface does send empty strings for required fields — and ' +
    'is not the device recording an absence, since the API gives those four no ' +
    'way to record one. AN ' +
    'EMPTY `devices` LIST IS A SYSTEM WITH NO LIBVIRT-BACKED VM DEVICES AT ' +
    'ALL, which includes a system with no libvirt-backed VMs. A machine ' +
    '`vms_list` reports with `source` `vm` AND NO ROW HERE NAMING IT HAS NO ' +
    'DEVICES ATTACHED — except that a row whose `vm` is null names no machine ' +
    'and could be its, so that reading holds only while every row carries a ' +
    '`vm`. One `vms_list` reports with `source` `virt_instance` HAS NO ROW HERE ' +
    'WHATEVER IS ATTACHED TO IT, so the same absence means opposite things for ' +
    'the two stacks and `source` is what tells them apart. This ' +
    'tool reports configuration and not liveness: it does not say whether a ' +
    'device is currently in use, whether the host still has the hardware, or ' +
    'why a VM failed to start — `vm_logs` is what carries that. It changes ' +
    'nothing: `vm_device_add`, `vm_device_update` and `vm_device_detach` do. NO field beyond those named here ' +
    'is returned, whatever a later TrueNAS release adds to any device kind.',
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    let rows: unknown;
    try {
      rows = await firstValueFrom(system.client.api.query('vm.device.query'));
    } catch (reason) {
      // Raised: an empty list would claim no VM has any device.
      throw new Error(`${DEVICES_UNREAD}${errorText(reason)}`, { cause: reason });
    }
    // The call directory's answer type also admits a bare row and a count.
    if (!Array.isArray(rows)) throw new Error(`${DEVICES_UNREAD}${NOT_A_DEVICE_LIST}`);
    return { devices: rows.map(readDevice) };
  },
};

/*
 * vm_start, vm_stop, vm_restart: libvirt stack only; an incus id is a string,
 * so a mis-aimed id is refused by the argument check. The methods answer
 * `null`, so each `execute` reads `vm.query` before and after the call (one
 * plan step that says it runs again). Nothing branches on either read: the
 * token binds the arguments, so `vm_start` refuses a running or suspended VM
 * at plan time and always calls `vm.start`, where the web UI would dispatch
 * to `vm.resume`.
 */

const VM_IDS_FROM =
  'the ids these tools take come from `vms_list`, from an entry whose `source` is `vm`';

/**
 * The `vm` argument, with `id`, its former name, accepted as a deprecated alias
 * for one release. Strict integer: `"4"` or `4.5` names no VM. The
 * message names the string ids a caller might pass instead: a legacy incus
 * VM's and a container's.
 */
function parseVmId(args: Record<string, unknown>): number {
  const vm = args['vm'] ?? null;
  const alias = args['id'] ?? null;
  if (vm !== null && alias !== null) {
    throw new Error('"id" is the deprecated name of "vm"; pass the machine\'s id as "vm" alone');
  }
  const raw = vm ?? alias;
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    throw new Error(
      '"vm" is required and must be a whole number — the numeric `id` `vms_list` reports for an entry ' +
        'whose `source` is `vm`. An entry whose `source` is `virt_instance` carries a STRING id and is a ' +
        'legacy incus VM, which these tools cannot reach at all, and a container is powered by ' +
        '`container_start`, `container_stop` and `container_restart`.',
    );
  }
  return raw;
}

interface VmPowerReading {
  listed: boolean;
  name: string | null;
  state: string | null;
  domain_state: string | null;
  /** Seconds an ACPI shutdown is waited for before `force_after_timeout` applies. */
  shutdown_timeout: number | null;
}

/**
 * The params the read reaches the middleware with. The empty options object is
 * real: `api.query` always sends `[filters ?? [], options ?? {}]`, so a step
 * without it would show a shorter call than the one that runs. The filter is
 * repeated inline in {@link readVmPower} (a const widens out of the filter
 * type); the spec pins each copy against its own literal.
 */
function vmReadParams(id: number): unknown {
  return [[['id', '=', id]], {}];
}

/**
 * The id is checked on the response: an unrecognised filter is dropped, and
 * the first row of the whole table is a different machine. States come through
 * {@link fromVmStack}, so they match `vms_list`.
 */
async function readVmPower(ctx: ToolContext, id: number): Promise<VmPowerReading> {
  const rows = await firstValueFrom(
    ctx.system.client.api.query('vm.query', [['id', '=', id]]),
  );
  const row = rows.find((candidate) => numberOrNull(candidate.id) === id);
  if (row === undefined) {
    return { listed: false, name: null, state: null, domain_state: null, shutdown_timeout: null };
  }
  const mapped = fromVmStack(row);
  return {
    listed: true,
    name: mapped.name,
    state: mapped.state,
    domain_state: mapped.domain_state,
    shutdown_timeout: numberOrNull(row.shutdown_timeout),
  };
}

interface VmPowerAttempt {
  reading: VmPowerReading | null;
  error: string | null;
}

/**
 * Caught: a failed read before the call must not cancel an approved mutation,
 * and one after it must not report a landed mutation as failed.
 */
async function attemptVmPower(ctx: ToolContext, id: number): Promise<VmPowerAttempt> {
  try {
    return { reading: await readVmPower(ctx, id), error: null };
  } catch (reason) {
    return { reading: null, error: errorText(reason) };
  }
}

type VmLookup = 'FOUND' | 'NOT_FOUND' | 'UNREADABLE';

function vmLookupOf(attempt: VmPowerAttempt): VmLookup {
  if (attempt.error !== null) return 'UNREADABLE';
  return attempt.reading !== null && attempt.reading.listed ? 'FOUND' : 'NOT_FOUND';
}

/**
 * The VM half of each result. `changed` compares `state` alone, null where
 * either reading is; `domain_state` is a different vocabulary and not compared.
 */
function vmPowerOutcome(
  id: number,
  previous: VmPowerAttempt,
  resulting: VmPowerAttempt,
): Record<string, unknown> {
  const previouslyState = previous.reading?.state ?? null;
  const resultingState = resulting.reading?.state ?? null;
  return {
    vm_id: id,
    previous_lookup: vmLookupOf(previous),
    previous_read_error: previous.error,
    previously_state: previouslyState,
    previously_domain_state: previous.reading?.domain_state ?? null,
    resulting_lookup: vmLookupOf(resulting),
    resulting_read_error: resulting.error,
    resulting_state: resultingState,
    resulting_domain_state: resulting.reading?.domain_state ?? null,
    changed:
      previouslyState === null || resultingState === null
        ? null
        : previouslyState !== resultingState,
  };
}

/** Named as well as numbered, so an approver can spot a mis-aimed id. */
function describeVm(reading: VmPowerReading, id: number): string {
  return `the virtual machine ${
    reading.name === null ? '(the system reported no name)' : `"${reading.name}"`
  } (id ${id})`;
}

function vmStateSentence(reading: VmPowerReading): string {
  if (reading.state === null) {
    return (
      'The state it is in could not be read when this plan was made, so what this call changes ' +
      'is NOT established here.'
    );
  }
  const domain =
    reading.domain_state === null
      ? ', and the system reported no libvirt `domain_state` beside it'
      : `, with libvirt's own \`domain_state\` \`${reading.domain_state}\``;
  return (
    `Its state read as \`${reading.state}\`${domain} when this plan was made. THAT READING IS ` +
    'FROM PLAN TIME AND IS NOT RE-CHECKED when the call runs.'
  );
}

/**
 * The read on either side of the mutation, as one step that says it runs
 * again. `secondRead` differs per tool: `vm_start` reads back at once, the
 * job-backed tools when their watch ends.
 */
function vmReadStep(id: number, secondRead: string): PlanStep {
  return {
    method: 'vm.query',
    params: vmReadParams(id),
    description:
      `Read the power state of the virtual machine with id ${id}, to report the state it was ` +
      `in before this call. Changes nothing. THIS SAME READ IS MADE AGAIN ${secondRead} — it ` +
      'is listed once because it is one call made twice.',
  };
}

const READ_AGAIN_AFTER_CALL =
  'IMMEDIATELY AFTER THE CALL, to report the state that resulted';

function readAgainAfterWatch(seconds: number): string {
  return (
    `WHEN THE WATCH BELOW ENDS — UP TO ${seconds} SECONDS AFTER THIS CALL IS MADE, AND NOT ` +
    'WHEN THE OPERATION FINISHES — to report the state reached by then'
  );
}

// A family's own vocabulary, passed to `watchJob`; an unknown state is never success.
const VM_JOB_SUCCESS_STATES = new Set(['SUCCESS', 'FINISHED']);

function vmWatchSentence(seconds: number): string {
  return (
    'This starts a background job; the job is then followed through the ' +
    "client's own tracking, which reads `core.get_jobs` and changes nothing, " +
    `for at most ${seconds} seconds. The operation continues after that whether ` +
    'or not it has finished.'
  );
}

/*
 * vm_start. The middleware's `ACTIVE_STATES` is RUNNING and SUSPENDED, and
 * `vm.start` raises "already running" for both, so a suspended VM gets that
 * misleading message. The plan refuses both with an accurate one (against
 * the usual already-in-target-state-is-not-an-error rule, because the
 * middleware raises). `vm.resume` is not in this catalog.
 */

interface VmStartArgs {
  id: number;
  overcommit: boolean;
}

/** Strict boolean: a coerced `"false"` would oversubscribe memory unapproved. */
function parseVmStartArgs(args: Record<string, unknown>): VmStartArgs {
  const id = parseVmId(args);
  const overcommit = args['overcommit'];
  if (overcommit != null && typeof overcommit !== 'boolean') {
    throw new Error('"overcommit" must be a boolean');
  }
  return { id, overcommit: overcommit === true };
}

// The options object is always sent, so the plan shows one call shape.
function vmStartParams(args: VmStartArgs): CallParams<ApiSurface, 'vm.start'> {
  return [args.id, { overcommit: args.overcommit }];
}

function vmStartRefusal(state: string, reading: VmPowerReading, id: number): string | null {
  if (state === 'RUNNING') {
    return (
      `${describeVm(reading, id)} is already in state \`RUNNING\` on this system, and the ` +
      'middleware REFUSES to start a VM that is already active rather than treating it as a ' +
      'no-op — so this call would fail.'
    );
  }
  if (state === 'SUSPENDED') {
    return (
      `${describeVm(reading, id)} is in state \`SUSPENDED\` on this system. The middleware ` +
      'counts SUSPENDED as ACTIVE, so `vm.start` refuses it — AND THE MESSAGE IT REFUSES WITH ' +
      'SAYS THE VM IS ALREADY RUNNING, WHICH IT IS NOT. What a suspended VM needs is ' +
      '`vm.resume`, and THERE IS NO TOOL IN THIS CATALOG THAT RESUMES ONE; the TrueNAS web ' +
      'interface is where that can be done.'
    );
  }
  return null;
}

function vmStartEffectSentence(reading: VmPowerReading): string {
  if (reading.state === null) {
    return (
      'Because that state could not be read, whether the middleware will accept this call is ' +
      'NOT established here — it refuses a VM that is already running or suspended.'
    );
  }
  return 'It was neither running nor suspended, so the middleware had no reason to refuse it.';
}

function overcommitSentence(overcommit: boolean): string {
  return overcommit
    ? 'OVERCOMMIT IS ON FOR THIS CALL: the VM is started even where this system does not have ' +
        'its memory free beside what the running VMs may still claim, so the memory this one ' +
        'is given is OVERSUBSCRIBED against the rest. That is a choice about the system and ' +
        'not a way of retrying a failed start.'
    : 'Overcommit is off, so the middleware starts this VM only where its memory is free ' +
        'beside what the running VMs may still claim; short of that the call fails with an ' +
        'out-of-memory error rather than starting the VM.';
}

export const vmStart: MutatingTool = {
  name: 'vm_start',
  description:
    'Powers on one virtual machine on a TrueNAS system. Two-phase: called ' +
    'without a confirmation_token it returns a plan for user approval; called ' +
    'with one it starts the VM. ONLY THE LIBVIRT-BACKED VMs CAN BE ' +
    'STARTED HERE — the ones `vms_list` reports with `source` `vm`. `vm` is ' +
    "that entry's numeric `id` on the system being targeted; AN ENTRY WHOSE " +
    '`source` IS `virt_instance` HAS A STRING id AND IS A DIFFERENT STACK THIS ' +
    'TOOL CANNOT REACH, and passing one is an error saying so. PLANNING ' +
    'AGAINST AN id NO VIRTUAL MACHINE HAS FAILS naming that id, so an approved ' +
    'plan is always about a machine that existed when it was made. PLANNING ' +
    'ALSO FAILS, NAMING THE STATE, WHERE THE VM IS ALREADY `RUNNING` OR IS ' +
    '`SUSPENDED`. Already-running is an error here rather than a no-op because ' +
    'THE MIDDLEWARE MAKES IT ONE — it raises instead of accepting the call. ' +
    'SUSPENDED IS REFUSED FOR A DIFFERENT REASON AND IT IS THE ONE WORTH ' +
    'READING: the middleware counts SUSPENDED as active, so `vm.start` rejects ' +
    'a suspended VM WITH A MESSAGE SAYING IT IS ALREADY RUNNING, WHICH IS NOT ' +
    'TRUE. A suspended VM needs `vm.resume`, and NOTHING IN THIS CATALOG ' +
    'RESUMES ONE — this tool does not, and will not silently do it for you. ' +
    'Both checks are made when the plan is made and ARE NOT REPEATED at ' +
    'execute time, so a VM whose state changes between the plan and the ' +
    'confirmation is refused by the middleware instead; and a VM whose state ' +
    'could not be READ is not refused, because an unreadable state is not a ' +
    'state that was read as running. `overcommit` DOES NOT RETRY A FAILED ' +
    'START AND IS NOT AN ERROR-SUPPRESSING FLAG: without it the middleware ' +
    'starts the VM only where its memory is free beside what running VMs may ' +
    'claim, and fails out-of-memory short of that; with it the VM ' +
    'is started anyway and the memory is OVERSUBSCRIBED against the other VMs. ' +
    '`vm_memory` has the figures. Default false. THE RESULT REPORTS THE STATE BEFORE AND ' +
    'AFTER, READ RATHER THAN ASSUMED: `vm.start` answers nothing at all, so ' +
    'this tool reads `vm.query` immediately before the call and again ' +
    'immediately after it. `previously_state` and `resulting_state` are those ' +
    "two readings of the middleware's own state word, and " +
    '`previously_domain_state` and `resulting_domain_state` are ' +
    "libvirt's own state beside each, exactly as `vms_list` reports the pair — " +
    'on the `vm` stack a machine that is not running commonly reads `STOPPED` ' +
    'whether it was shut down or died, and `domain_state` is where `CRASHED` ' +
    'or `SHUTOFF` separates those. `changed` IS THE TWO `state` READINGS ' +
    'COMPARED AND NOTHING ELSE — the `domain_state` pair is reported beside ' +
    'them and is NOT part of it, so a machine whose `state` did not move ' +
    'reports `changed: false` however its `domain_state` read. `changed` is ' +
    'NULL WHERE EITHER READING IS, WHICH IS NOT "NOTHING CHANGED". ' +
    '`previous_lookup` and `resulting_lookup` say what each read did: `FOUND` ' +
    'is a read that named this machine, `NOT_FOUND` a read that completed and ' +
    'listed none under this id, `UNREADABLE` a read that failed — with ' +
    '`previous_read_error` and `resulting_read_error` naming why and null ' +
    'otherwise. A `FOUND` beside a null state is a fourth case those three ' +
    'words do not separate: the machine was listed and reported no state this ' +
    'tool could read. THE CALL IS MADE IN ALL OF THOSE CASES AND NOTHING ' +
    'BRANCHES ON EITHER READ, because what runs must be what was approved — ' +
    'and a read that failed after the call is not a failed call: the VM was ' +
    'started and this tool simply could not establish the outcome. A START IS ' +
    'NOT AN INSTANT: `vm.start` returns once the domain has been asked to ' +
    'start, so `resulting_state` can still read `STOPPED` or report a ' +
    'transitional word on a machine that comes up moments later — call ' +
    '`vms_list` again to settle it, and `vm_logs` is where a machine that ' +
    "will not boot says why. THIS TOOL CANNOT STOP OR RESTART A VM (`vm_stop` " +
    'and `vm_restart` do), cannot resume a suspended one, and cannot create, ' +
    'change, clone or delete one.',
  inputSchema: {
    type: 'object',
    properties: {
      vm: {
        type: 'integer',
        description:
          "The virtual machine's numeric `id` as `vms_list` reports it for an " +
          'entry whose `source` is `vm`, on the system being targeted.',
      },
      overcommit: {
        type: 'boolean',
        default: false,
        description:
          'Start the VM even where this system does not have its memory ' +
          'free beside what running VMs may claim, oversubscribing the memory. ' +
          'This is not a retry flag. Default false.',
      },
    },
    required: ['vm'],
  },
  requiredRole: Role.Full,
  mutating: true,
  destructiveness: 'reversible',
  // An id means a different VM on every system.
  singleSystem: true,
  normalizeArgs(rawArgs) {
    const args = parseVmStartArgs(rawArgs);
    return { vm: args.id, overcommit: args.overcommit };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const args = parseVmStartArgs(rawArgs);
    const reading = await readVmPower(ctx, args.id);
    if (!reading.listed) {
      throw new Error(
        `No virtual machine with id ${args.id} on the \`vm\` stack of this system — ${VM_IDS_FROM}`,
      );
    }
    // An unreadable state refuses nothing; the middleware may well accept.
    const refusal = reading.state === null ? null : vmStartRefusal(reading.state, reading, args.id);
    if (refusal !== null) throw new Error(refusal);
    const memory = await readVmMemoryFit(ctx, args.id);
    return [
      vmReadStep(args.id, READ_AGAIN_AFTER_CALL),
      {
        method: 'vm.start',
        params: vmStartParams(args),
        description:
          `Start ${describeVm(reading, args.id)}. ${vmStateSentence(reading)} ` +
          `${vmStartEffectSentence(reading)} ${overcommitSentence(args.overcommit)} ` +
          vmMemoryFitSentence(memory, args.overcommit),
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const args = parseVmStartArgs(rawArgs);
    const previous = await attemptVmPower(ctx, args.id);
    // Unconditional: the token cannot bind a branch on state read now.
    await firstValueFrom(ctx.system.client.api.call('vm.start', vmStartParams(args)));
    const resulting = await attemptVmPower(ctx, args.id);
    return {
      ...vmPowerOutcome(args.id, previous, resulting),
      requested_overcommit: args.overcommit,
    };
  },
};

/*
 * vm_stop. The plan names which shutdown path runs (forced, ACPI then forced,
 * ACPI only), since "stop this VM" would hide the one that loses data.
 */

const VM_STOP_WATCH_MS = 30_000;

const VM_STOP_WATCH_SECONDS = VM_STOP_WATCH_MS / 1000;

interface VmStopArgs {
  id: number;
  force: boolean;
  forceAfterTimeout: boolean;
}

/** Strict booleans: a coercion could destroy a guest under a graceful approval. */
function parseVmStopArgs(args: Record<string, unknown>): VmStopArgs {
  const id = parseVmId(args);
  const force = args['force'];
  if (force != null && typeof force !== 'boolean') {
    throw new Error('"force" must be a boolean');
  }
  const forceAfterTimeout = args['force_after_timeout'];
  if (forceAfterTimeout != null && typeof forceAfterTimeout !== 'boolean') {
    throw new Error('"force_after_timeout" must be a boolean');
  }
  return { id, force: force === true, forceAfterTimeout: forceAfterTimeout === true };
}

// `JobParams`: a job method is not in the call directory. Both options always sent.
function vmStopParams(args: VmStopArgs): JobParams<ApiSurface, 'vm.stop'> {
  return [args.id, { force: args.force, force_after_timeout: args.forceAfterTimeout }];
}

/** No unit asserted: the surface declares `shutdown_timeout` a bare number. */
function shutdownTimeoutPhrase(reading: VmPowerReading): string {
  return reading.shutdown_timeout === null
    ? 'how long it waits is the VM\'s own `shutdown_timeout`, WHICH THIS SYSTEM REPORTED NO ' +
        'VALUE FOR that this tool could read — so how long "graceful" lasts here is NOT ' +
        'established'
    : `how long it waits is the VM's own \`shutdown_timeout\`, which this system records as ` +
        `${reading.shutdown_timeout} — THE API DECLARES NO UNIT FOR THAT NUMBER and none is ` +
        'asserted here, so it is not to be converted';
}

function stopPathSentence(args: VmStopArgs, reading: VmPowerReading): string {
  if (args.force) {
    return (
      'THIS DESTROYS THE DOMAIN IMMEDIATELY — `force` is true, which is the power-cord case: ' +
      'the guest is not asked to shut down, is given no chance to flush anything it is holding, ' +
      'and WHATEVER IT HAD NOT WRITTEN TO DISK IS LOST. No ACPI shutdown is attempted and the ' +
      "VM's `shutdown_timeout` does not apply. `force_after_timeout` is not reached and makes " +
      'no difference here.'
    );
  }
  const graceful = `This asks the guest to shut down over ACPI and waits for it to go: ${shutdownTimeoutPhrase(
    reading,
  )}.`;
  return args.forceAfterTimeout
    ? `${graceful} IF THE GUEST HAS NOT STOPPED BY THEN THE DOMAIN IS DESTROYED ANYWAY, because ` +
        '`force_after_timeout` is true — so a guest that is slow to shut down, or that ignores ' +
        'ACPI entirely, loses whatever it had not written by that point.'
    : `${graceful} \`force_after_timeout\` is false, so the domain is NOT destroyed when that ` +
        'time runs out. WHAT THE SYSTEM DOES WITH A GUEST THAT HAS NOT STOPPED BY THEN IS ' +
        '(unconfirmed) HERE — it was not read off a live system and the API surface does not ' +
        'say — so a VM still reading as running afterwards is not evidence this call failed.';
}

/** Empty unless STOPPED; an unreadable state is already said by {@link vmStateSentence}. */
function vmStopEffectSentence(reading: VmPowerReading): string {
  if (reading.state === 'STOPPED') {
    return (
      ' IT ALREADY READ AS `STOPPED` WHEN THIS PLAN WAS MADE, and this plan does not refuse ' +
      'that: whether the middleware treats stopping an already-stopped VM as a no-op or ' +
      'rejects it is (unconfirmed) here.'
    );
  }
  return '';
}

export const vmStop: MutatingTool = {
  name: 'vm_stop',
  description:
    'Powers off one virtual machine on a TrueNAS system and reports how far it ' +
    'got. Two-phase: called without a confirmation_token it returns a plan for ' +
    'user approval; called with one it starts the stop. ONLY THE ' +
    'LIBVIRT-BACKED VMs CAN BE STOPPED HERE — the ones `vms_list` reports with ' +
    "`source` `vm`. `vm` is that entry's numeric `id` on the system being " +
    'targeted; AN ENTRY WHOSE `source` IS `virt_instance` HAS A STRING id AND ' +
    'IS A DIFFERENT STACK THIS TOOL CANNOT REACH. PLANNING AGAINST AN id NO ' +
    'VIRTUAL MACHINE HAS FAILS naming that id. WHICH OF TWO SHUTDOWN PATHS ' +
    'RUNS IS YOUR CHOICE AND THE ARGUMENTS ARE HOW IT IS MADE. `force: true` ' +
    'DESTROYS THE DOMAIN IMMEDIATELY — the power-cord case: the guest is never ' +
    'asked to shut down and ANYTHING IT HAD NOT WRITTEN TO DISK IS LOST. ' +
    '`force: false` (the default) sends an ACPI shutdown and waits the VM\'s ' +
    "own `shutdown_timeout`, and then `force_after_timeout` decides: true " +
    'DESTROYS THE DOMAIN ANYWAY when that time runs out, false does not. Both ' +
    'default false, so the default is the graceful path that never forces. THE ' +
    "PLAN NAMES THE VM'S OWN `shutdown_timeout` so an approver knows how long " +
    'that wait is, AND NO UNIT IS ASSERTED FOR IT: this API declares it as a ' +
    'bare number, nothing in it states what the number counts, and it must not ' +
    'be converted. It is optional on the machine, and the plan says outright ' +
    'where the system reported none. THE RESULT IS ABOUT THE JOB THIS CALL ' +
    'STARTED, AND "STARTED" IS NOT "STOPPED". A graceful shutdown waits on a ' +
    'guest operating system and need not be quick, so this tool WATCHES THE ' +
    'JOB FOR AT MOST `watched_seconds` AND THEN RETURNS WHATEVER IT HAS, ' +
    'leaving the stop going. It never waits for the stop to finish. THE WATCH ' +
    'ALSO ENDS IF FOLLOWING THE JOB FAILS — a dropped connection, a failed ' +
    'read of the job list — and that is reported as what was established ' +
    'rather than as the stop having failed, since it was already under way. A ' +
    'failure BEFORE anything was seen of the job fails this call instead, and ' +
    'even then MAY STILL HAVE STARTED THE STOP: read `vms_list` rather than ' +
    'assuming nothing happened. `ended` is whether the job was ESTABLISHED to ' +
    'have reached a state it will not move out of. TRUE MEANS THE JOB IS OVER. ' +
    'FALSE MEANS NOTHING WAS ESTABLISHED AND IS NOT ONE ANSWER — the stop is ' +
    'still going, or the watch was cut short by either of the failures above, ' +
    'or the job reached a state the system does not treat as ending a run, or ' +
    'the job reported a state this tool could not read, or no job was seen at ' +
    'all. `job_state` and `job_id` narrow that and DO NOT PARTITION IT. IN ' +
    'NONE OF THEM HAS ANYTHING FAILED. `succeeded` is true where the job ENDED ' +
    'in a state this catalog reads as success, false where it ENDED in any ' +
    'other state, and NULL WHERE NOTHING ESTABLISHED IT — which is every case ' +
    'where `ended` is false. A null `succeeded` IS NEITHER A FAILURE NOR A ' +
    'SUCCESS, and A STATE THAT LOOKS LIKE A SUCCESS DOES NOT MAKE ONE: it is ' +
    'null beside a `job_state` of `SUCCESS` where the job was not established ' +
    'to be over. NO STATE THIS CATALOG DOES NOT KNOW IS EVER READ AS A ' +
    'SUCCESS; `SUCCESS` and `FINISHED` are the two it counts. `job_state` is ' +
    'the state the system last reported, passed through as it spelled it. The ' +
    "job's `result` is NOT read and could not settle any of this: `vm.stop` " +
    'returns nothing, so a finished job carries a null result whether it ' +
    'worked or failed. `error` is the text the job recorded and is null where ' +
    'it recorded none. `finished_at` is when the job ended, as an ISO 8601 UTC ' +
    'timestamp, REPORTED ONLY WHERE `ended` IS TRUE and null everywhere else ' +
    'even if the job record carries a time. `job_id` is the job\'s numeric ' +
    'identity, TAKEN FROM THE JOB EVENT THAT NAMED THIS REQUEST rather than ' +
    'from anything read about the job afterwards, so it is reported even where ' +
    'the watch established nothing else; it is null where no such event was ' +
    'seen within the watch, and also where one was seen and the id it carried ' +
    'was not a number this tool could read. NEITHER MEANS THE STOP DID NOT ' +
    'START. `watched_seconds` is the CEILING that applied, not how long the ' +
    'watch actually lasted. THE VM STATES ARE READ RATHER THAN ASSUMED: ' +
    '`vm.stop` answers nothing, so this tool reads `vm.query` immediately ' +
    'before the call and again after the watch ends. `previously_state` and ' +
    "`resulting_state` are those two readings of the middleware's own state " +
    'word, with `previously_domain_state` and `resulting_domain_state` ' +
    "carrying libvirt's own state beside each, exactly as `vms_list` reports " +
    'the pair — a machine that is not running commonly reads `STOPPED` ' +
    'whether it was shut down or died, and `domain_state` is where `CRASHED` ' +
    'or `SHUTOFF` separates those. `resulting_state` IS READ WHEN THE WATCH ' +
    'ENDS AND NOT WHEN THE STOP DOES, so on a VM that is still shutting down ' +
    'it is the state part-way through and not the state it settles in. ' +
    '`changed` IS THE TWO `state` READINGS COMPARED AND NOTHING ELSE — the ' +
    '`domain_state` pair is reported beside them and is NOT part of it — and ' +
    'is NULL WHERE EITHER READING IS, WHICH IS NOT "NOTHING CHANGED". ' +
    '`previous_lookup` and `resulting_lookup` say what each read did: `FOUND`, ' +
    '`NOT_FOUND`, or `UNREADABLE` with `previous_read_error` and ' +
    '`resulting_read_error` naming why. A `FOUND` beside a null state is a ' +
    'fourth case those words do not separate: the machine was listed and ' +
    'reported no state this tool could read. THE CALL IS MADE IN ALL OF THOSE ' +
    'CASES AND NOTHING BRANCHES ON EITHER READ. THIS TOOL CANNOT STOP A ' +
    'RUNNING JOB once it has started one, cannot start a VM (`vm_start` does) ' +
    'or restart one (`vm_restart` does), cannot suspend or resume one, and ' +
    'CANNOT RECOVER DATA A FORCED STOP LOST — starting the VM again boots it ' +
    'from what reached the disk.',
  resultGuidance: WATCH_ERROR_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      vm: {
        type: 'integer',
        description:
          "The virtual machine's numeric `id` as `vms_list` reports it for an " +
          'entry whose `source` is `vm`, on the system being targeted.',
      },
      force: {
        type: 'boolean',
        default: false,
        description:
          'Destroy the domain immediately instead of asking the guest to shut ' +
          'down. The guest is given no chance to flush anything it holds and ' +
          'unwritten data is lost. Default false.',
      },
      force_after_timeout: {
        type: 'boolean',
        default: false,
        description:
          'Destroy the domain if the guest has not shut down within the VM\'s ' +
          'own `shutdown_timeout`. Ignored when `force` is true, which ' +
          'destroys it at once. Default false.',
      },
    },
    required: ['vm'],
  },
  requiredRole: Role.Full,
  mutating: true,
  // The operation is reversible; data lost to a forced stop is not, and the
  // description and plan say so.
  destructiveness: 'reversible',
  // An id means a different VM on every system.
  singleSystem: true,
  normalizeArgs(rawArgs) {
    const args = parseVmStopArgs(rawArgs);
    return { vm: args.id, force: args.force, force_after_timeout: args.forceAfterTimeout };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const args = parseVmStopArgs(rawArgs);
    const reading = await readVmPower(ctx, args.id);
    if (!reading.listed) {
      throw new Error(
        `No virtual machine with id ${args.id} on the \`vm\` stack of this system — ${VM_IDS_FROM}`,
      );
    }
    return [
      vmReadStep(args.id, readAgainAfterWatch(VM_STOP_WATCH_SECONDS)),
      {
        method: 'vm.stop',
        params: vmStopParams(args),
        description:
          `Stop ${describeVm(reading, args.id)}. ${vmStateSentence(reading)}` +
          `${vmStopEffectSentence(reading)} ${stopPathSentence(args, reading)} ` +
          vmWatchSentence(VM_STOP_WATCH_SECONDS),
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const args = parseVmStopArgs(rawArgs);
    const previous = await attemptVmPower(ctx, args.id);
    const api = ctx.system.client.api;
    const job = await watchJob(api, api.callAndGetJobId('vm.stop', vmStopParams(args)), {
      watchMs: VM_STOP_WATCH_MS,
      successStates: VM_JOB_SUCCESS_STATES,
    });
    // Read when the watch ends, which is not necessarily when the stop does.
    const resulting = await attemptVmPower(ctx, args.id);
    return {
      ...vmPowerOutcome(args.id, previous, resulting),
      requested_force: args.force,
      requested_force_after_timeout: args.forceAfterTimeout,
      watched_seconds: VM_STOP_WATCH_SECONDS,
      ...job,
    };
  },
};

/*
 * vm_restart. `vm.restart` takes only the id; the middleware's `restart_vm`
 * hard-codes `force_after_timeout=True` on the stop and `overcommit=True` on
 * the start. That is read from the TrueNAS source, not this API surface
 * (unconfirmed). What it does to an already-stopped VM is also unconfirmed,
 * so the plan neither refuses nor promises that case.
 */

// Its own constant though equal to the stop's: each tool's bound moves alone.
const VM_RESTART_WATCH_MS = 30_000;

const VM_RESTART_WATCH_SECONDS = VM_RESTART_WATCH_MS / 1000;

function vmRestartParams(id: number): JobParams<ApiSurface, 'vm.restart'> {
  return [id];
}

const RESTART_COMPOSITION =
  'A RESTART IS NOT A `vm_stop` FOLLOWED BY A `vm_start` WITH THEIR DEFAULTS, and the two ' +
  'differences are both decisions the middleware makes for you and this call has no argument ' +
  'for. FIRST, THE STOP HALF FORCES AFTER THE TIMEOUT: it runs with ' +
  '`force_after_timeout` set, so a guest that has not shut down within its own ' +
  '`shutdown_timeout` IS DESTROYED, losing whatever it had not written to disk — `vm_stop` ' +
  'offers that as a choice and this does not. SECOND, THE START HALF OVERCOMMITS: it runs ' +
  'with `overcommit` set, so the VM is started even where this system does not have enough ' +
  'free memory for every VM configured on it, and a machine `vm_start` would have refused ' +
  'out-of-memory comes back up here. If the stop half fails the start half does not run, so a ' +
  'failed restart can leave the VM stopped. NONE OF THAT IS ON THIS API: `vm.restart` takes ' +
  'the id and nothing else and states none of it — the account is read from the TrueNAS ' +
  'implementation and is NOT something this catalog can check.';

export const vmRestart: MutatingTool = {
  name: 'vm_restart',
  description:
    'Restarts one virtual machine on a TrueNAS system — stopping it and ' +
    'starting it again — and reports how far it got. Two-phase: called ' +
    'without a confirmation_token it returns a plan for user approval; called ' +
    'with one it starts the restart. ONLY THE LIBVIRT-BACKED VMs CAN BE ' +
    'RESTARTED HERE — the ones `vms_list` reports with `source` `vm`. `vm` is ' +
    "that entry's numeric `id` on the system being targeted; AN ENTRY WHOSE " +
    '`source` IS `virt_instance` HAS A STRING id AND IS A DIFFERENT STACK THIS ' +
    'TOOL CANNOT REACH. It takes no other argument. PLANNING AGAINST AN id NO ' +
    'VIRTUAL MACHINE HAS FAILS naming that id. A RESTART IS NOT A `vm_stop` ' +
    'FOLLOWED BY A `vm_start` WITH THEIR DEFAULTS, and the two differences are ' +
    'decisions this call gives you no way to make. THE STOP HALF FORCES AFTER ' +
    "THE TIMEOUT: a guest that has not shut down within the VM's own " +
    '`shutdown_timeout` IS DESTROYED and loses whatever it had not written to ' +
    'disk — `vm_stop` offers that as a choice through `force_after_timeout` ' +
    'and this tool does not. THE START HALF OVERCOMMITS MEMORY: the VM is ' +
    'started even where this system has not got enough free memory for every ' +
    'VM configured on it, so a machine `vm_start` would have refused ' +
    'out-of-memory comes back up here. If the stop half fails the start half ' +
    'does not run, so a failed restart can leave the VM stopped. NEITHER OF ' +
    'THOSE IS ON THIS API SURFACE — `vm.restart` takes the id and nothing else ' +
    'and states none of it — SO THE ACCOUNT ABOVE IS READ FROM THE TRUENAS ' +
    'IMPLEMENTATION AND IS NOT SOMETHING THIS CATALOG CAN CHECK. WHAT A ' +
    'RESTART DOES TO A VM THAT IS ALREADY STOPPED IS (unconfirmed) HERE: it ' +
    'depends on how the stop half behaves against an inactive domain, which is ' +
    'not readable from this repository and was not run against a live system. ' +
    'The plan does not refuse an already-stopped VM and it does not promise ' +
    'the call will be accepted either; use `vm_start` where the machine is ' +
    'known to be off. THE RESULT IS ABOUT THE JOB THIS CALL STARTED, AND ' +
    '"STARTED" IS NOT "RESTARTED". A restart waits on a guest operating system ' +
    'shutting down, so this tool WATCHES THE JOB FOR AT MOST `watched_seconds` ' +
    'AND THEN RETURNS WHATEVER IT HAS, leaving the restart going. It never ' +
    'waits for the restart to finish. THE WATCH ALSO ENDS IF FOLLOWING THE JOB ' +
    'FAILS — a dropped connection, a failed read of the job list — and that is ' +
    'reported as what was established rather than as the restart having ' +
    'failed, since it was already under way. A failure BEFORE anything was ' +
    'seen of the job fails this call instead, and even then MAY STILL HAVE ' +
    'STARTED THE RESTART: read `vms_list` rather than assuming nothing ' +
    'happened. `ended` is whether the job was ESTABLISHED to have reached a ' +
    'state it will not move out of. TRUE MEANS THE JOB IS OVER. FALSE MEANS ' +
    'NOTHING WAS ESTABLISHED AND IS NOT ONE ANSWER — the restart is still ' +
    'going, or the watch was cut short by either of the failures above, or the ' +
    'job reached a state the system does not treat as ending a run, or the job ' +
    'reported a state this tool could not read, or no job was seen at all. ' +
    '`job_state` and `job_id` narrow that and DO NOT PARTITION IT. IN NONE OF ' +
    'THEM HAS ANYTHING FAILED. `succeeded` is true where the job ENDED in a ' +
    'state this catalog reads as success, false where it ENDED in any other ' +
    'state, and NULL WHERE NOTHING ESTABLISHED IT — which is every case where ' +
    '`ended` is false. A null `succeeded` IS NEITHER A FAILURE NOR A SUCCESS, ' +
    'and A STATE THAT LOOKS LIKE A SUCCESS DOES NOT MAKE ONE: it is null ' +
    'beside a `job_state` of `SUCCESS` where the job was not established to be ' +
    'over. NO STATE THIS CATALOG DOES NOT KNOW IS EVER READ AS A SUCCESS; ' +
    '`SUCCESS` and `FINISHED` are the two it counts. `job_state` is the state ' +
    "the system last reported, passed through as it spelled it. The job's " +
    '`result` is NOT read and could not settle any of this: `vm.restart` ' +
    'returns nothing, so a finished job carries a null result whether it ' +
    'worked or failed. `error` is the text the job recorded and is null where ' +
    'it recorded none. `finished_at` is when the job ended, as an ISO 8601 UTC ' +
    'timestamp, REPORTED ONLY WHERE `ended` IS TRUE and null everywhere else ' +
    'even if the job record carries a time. `job_id` is the job\'s numeric ' +
    'identity, TAKEN FROM THE JOB EVENT THAT NAMED THIS REQUEST rather than ' +
    'from anything read about the job afterwards, so it is reported even where ' +
    'the watch established nothing else; it is null where no such event was ' +
    'seen within the watch, and also where one was seen and the id it carried ' +
    'was not a number this tool could read. NEITHER MEANS THE RESTART DID NOT ' +
    'START. `watched_seconds` is the CEILING that applied, not how long the ' +
    'watch actually lasted. THE VM STATES ARE READ RATHER THAN ASSUMED: ' +
    '`vm.restart` answers nothing, so this tool reads `vm.query` immediately ' +
    'before the call and again after the watch ends. `previously_state` and ' +
    "`resulting_state` are those two readings of the middleware's own state " +
    'word, with `previously_domain_state` and `resulting_domain_state` ' +
    "carrying libvirt's own state beside each, exactly as `vms_list` reports " +
    'the pair. `resulting_state` IS READ WHEN THE WATCH ENDS AND NOT WHEN THE ' +
    'RESTART DOES, and a restart passes THROUGH being stopped on its way back ' +
    'up — so a `resulting_state` of `STOPPED` is as likely to be a machine ' +
    'part-way through as one that failed to come back, AND THIS TOOL DOES NOT ' +
    'SEPARATE THE TWO. A `changed: false` ACROSS A RESTART IS THE ORDINARY ' +
    'ANSWER FOR A SUCCESSFUL ONE, since a VM that was running and is running ' +
    'again read the same both times: `changed` IS THE TWO `state` READINGS ' +
    'COMPARED AND NOTHING ELSE — the `domain_state` pair is reported beside ' +
    'them and is NOT part of it — SO IT IS NOT A STATEMENT ABOUT WHETHER THE ' +
    'MACHINE WAS RESTARTED. It is NULL WHERE EITHER READING IS, WHICH IS NOT ' +
    '"NOTHING CHANGED". `previous_lookup` and `resulting_lookup` say what each ' +
    'read did: `FOUND`, `NOT_FOUND`, or `UNREADABLE` with ' +
    '`previous_read_error` and `resulting_read_error` naming why. A `FOUND` ' +
    'beside a null state is a fourth case those words do not separate: the ' +
    'machine was listed and reported no state this tool could read. THE CALL ' +
    'IS MADE IN ALL OF THOSE CASES AND NOTHING BRANCHES ON EITHER READ. THIS ' +
    'TOOL CANNOT STOP A RUNNING JOB once it has started one, cannot start or ' +
    'stop a VM without the other half (`vm_start` and `vm_stop` do), cannot ' +
    'suspend or resume one, and CANNOT RECOVER DATA THE FORCED STOP LOST.',
  resultGuidance: WATCH_ERROR_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      vm: {
        type: 'integer',
        description:
          "The virtual machine's numeric `id` as `vms_list` reports it for an " +
          'entry whose `source` is `vm`, on the system being targeted.',
      },
    },
    required: ['vm'],
  },
  requiredRole: Role.Full,
  mutating: true,
  // As for `vm_stop`: data lost to the forced stop is in the description.
  destructiveness: 'reversible',
  // An id means a different VM on every system.
  singleSystem: true,
  normalizeArgs(rawArgs) {
    return { vm: parseVmId(rawArgs) };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const id = parseVmId(rawArgs);
    const reading = await readVmPower(ctx, id);
    if (!reading.listed) {
      throw new Error(
        `No virtual machine with id ${id} on the \`vm\` stack of this system — ${VM_IDS_FROM}`,
      );
    }
    return [
      vmReadStep(id, readAgainAfterWatch(VM_RESTART_WATCH_SECONDS)),
      {
        method: 'vm.restart',
        params: vmRestartParams(id),
        description:
          `Restart ${describeVm(reading, id)}. ${vmStateSentence(reading)} ` +
          `${RESTART_COMPOSITION} ` +
          vmWatchSentence(VM_RESTART_WATCH_SECONDS),
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const id = parseVmId(rawArgs);
    const previous = await attemptVmPower(ctx, id);
    const api = ctx.system.client.api;
    const job = await watchJob(api, api.callAndGetJobId('vm.restart', vmRestartParams(id)), {
      watchMs: VM_RESTART_WATCH_MS,
      successStates: VM_JOB_SUCCESS_STATES,
    });
    // After the watch; a restart passes through STOPPED on its way back up.
    const resulting = await attemptVmPower(ctx, id);
    return {
      ...vmPowerOutcome(id, previous, resulting),
      watched_seconds: VM_RESTART_WATCH_SECONDS,
      ...job,
    };
  },
};

/*
 * vm_clone: a plain call answering a bare boolean, so the clone is found by
 * listing every VM before and after and taking the new id. A lookup by name
 * would not work: with `name` omitted the middleware derives one by a rule
 * this surface does not state. The listing is one plan step that says it runs
 * again, and nothing branches on either read. What a clone copies is read
 * from the TrueNAS source and stated as such in {@link CLONE_COMPOSITION}.
 */

interface VmCloneArgs {
  id: number;
  /** Null where the middleware derives the name. */
  name: string | null;
}

/** An empty `name` is refused rather than read as no name. */
function parseVmCloneArgs(args: Record<string, unknown>): VmCloneArgs {
  const id = parseVmId(args);
  const name = args['name'];
  if (name != null && (typeof name !== 'string' || name.length === 0)) {
    throw new Error(
      '"name" must be a non-empty string — the name to give the clone. Omit it entirely to let ' +
        'the middleware derive one from the source VM\'s name.',
    );
  }
  return { id, name: name == null ? null : name };
}

// The name is always sent (null where none was chosen), so the plan shows one call shape.
function vmCloneParams(args: VmCloneArgs): CallParams<ApiSurface, 'vm.clone'> {
  return [args.id, args.name];
}

type VmListing = Map<number, string | null>;

/**
 * Both positional params, as `api.query` sends them. `select` only saves
 * bandwidth; a newer middleware pads projected rows, so fields are still named.
 */
function vmListingParams(): unknown {
  return [[], { select: ['id', 'name'] }];
}

/** A row whose id could not be read is left out: it can neither be the clone nor rule one out. */
async function readVmListing(ctx: ToolContext): Promise<VmListing> {
  const rows = await firstValueFrom(
    // Inline: a hoisted options literal widens the rows to a partial entity.
    ctx.system.client.api.query('vm.query', [], { select: ['id', 'name'] }),
  );
  const listing: VmListing = new Map();
  for (const row of rows) {
    const id = numberOrNull(row.id);
    if (id !== null) listing.set(id, textOrNull(row.name));
  }
  return listing;
}

interface VmListingAttempt {
  listing: VmListing | null;
  error: string | null;
}

/** Caught, for {@link attemptVmPower}'s reasons. */
async function attemptVmListing(ctx: ToolContext): Promise<VmListingAttempt> {
  try {
    return { listing: await readVmListing(ctx), error: null };
  } catch (reason) {
    return { listing: null, error: errorText(reason) };
  }
}

/** Null where either listing failed; an empty list would say no machine appeared. */
function appearedVmIds(previous: VmListing | null, resulting: VmListing | null): number[] | null {
  if (previous === null || resulting === null) return null;
  return [...resulting.keys()].filter((id) => !previous.has(id));
}

function sourceLookupOf(attempt: VmListingAttempt, id: number): VmLookup {
  if (attempt.listing === null) return 'UNREADABLE';
  return attempt.listing.has(id) ? 'FOUND' : 'NOT_FOUND';
}

interface VmCloneDisk {
  /** The zvol or path backing it. */
  label: string;
  /** No unit asserted. */
  size: number | null;
  /** A `DISK` need not be zvol-backed; both zvol fields are optional. */
  zvolNamed: boolean;
}

interface VmCloneDisks {
  disks: VmCloneDisk[];
  /** `RAW` devices, whose treatment by a clone is unestablished. */
  files: VmCloneDisk[];
  /**
   * Rows that could not be ruled out as disks (unmapped `dtype` such as
   * `ISCSI_DISK`, non-record attributes, no owning VM). Counted, not dropped:
   * dropping them would understate what the clone can occupy.
   */
  unreadable: number;
  error: string | null;
}

const UNNAMED_DISK = '(the system named no zvol or path for it)';

// Declared kinds with no zvol field: ruled out, unlike an unmapped kind.
const NON_DISK_DEVICE_KINDS = new Set(['CDROM', 'DISPLAY', 'NIC', 'PCI', 'USB']);

type CloneDiskReading =
  | { kind: 'DISK' | 'RAW'; disk: VmCloneDisk }
  | { kind: 'UNREADABLE' }
  | null;

/**
 * Null for another machine's row (the owner is checked on the response, since
 * an unrecognised filter is dropped) or a non-disk kind. A row with no
 * readable owner could be this VM's, so it counts as `UNREADABLE`.
 */
function readCloneDisk(entry: unknown, id: number): CloneDiskReading {
  const row = (recordOrNull(entry) ?? {}) as Partial<VmDeviceEntry>;
  const owner = numberOrNull(row.vm);
  if (owner !== null && owner !== id) return null;
  if (owner === null) return { kind: 'UNREADABLE' };
  const held = recordOrNull(row.attributes) ?? {};
  const dtype = textOrNull(held['dtype']);
  if (dtype !== null && NON_DISK_DEVICE_KINDS.has(dtype)) return null;
  switch (dtype) {
    case 'DISK': {
      const disk = held as AttributesOf<'DISK'>;
      const zvolName = textOrNull(disk.zvol_name);
      return {
        kind: 'DISK',
        disk: {
          label: zvolName ?? textOrNull(disk.path) ?? UNNAMED_DISK,
          size: numberOrNull(disk.zvol_volsize),
          zvolNamed: zvolName !== null,
        },
      };
    }
    case 'RAW': {
      const raw = held as AttributesOf<'RAW'>;
      return {
        kind: 'RAW',
        disk: {
          label: textOrNull(raw.path) ?? UNNAMED_DISK,
          size: numberOrNull(raw.size),
          zvolNamed: false,
        },
      };
    }
    default:
      return { kind: 'UNREADABLE' };
  }
}

/**
 * A plan-time supporting read: its failure is stated in the plan, never fails
 * it. A non-list answer counts as a failure.
 */
async function readVmCloneDisks(ctx: ToolContext, id: number): Promise<VmCloneDisks> {
  let answered: unknown;
  try {
    answered = await firstValueFrom(
      ctx.system.client.api.query('vm.device.query', [['vm', '=', id]]),
    );
  } catch (reason) {
    return { disks: [], files: [], unreadable: 0, error: errorText(reason) };
  }
  if (!Array.isArray(answered)) {
    return { disks: [], files: [], unreadable: 0, error: NOT_A_DEVICE_LIST };
  }
  const disks: VmCloneDisk[] = [];
  const files: VmCloneDisk[] = [];
  let unreadable = 0;
  for (const entry of answered) {
    const read = readCloneDisk(entry, id);
    if (read === null) continue;
    if (read.kind === 'UNREADABLE') unreadable += 1;
    else (read.kind === 'DISK' ? disks : files).push(read.disk);
  }
  return { disks, files, unreadable, error: null };
}

// A disk with no zvol says so in its own phrase, not in a sentence beside the list.
function diskPhrase(disk: VmCloneDisk): string {
  const size =
    disk.size === null
      ? 'this system reported no `zvol_volsize` this tool could read'
      : `\`zvol_volsize\` ${disk.size}`;
  return `${disk.label} (${size}${disk.zvolNamed ? '' : ', AND IT NAMED NO ZVOL'})`;
}

function rawDiskPhrase(disk: VmCloneDisk): string {
  return disk.size === null
    ? `${disk.label} (this system reported no \`size\` this tool could read)`
    : `${disk.label} (\`size\` ${disk.size})`;
}

/** All-or-nothing: a total over the readable sizes would understate the copy. */
function diskTotalPhrase(disks: VmCloneDisk[]): string {
  const sizes = disks.map((disk) => disk.size);
  if (sizes.some((size) => size === null)) {
    return (
      'THEY DO NOT ADD UP TO A TOTAL HERE, because this system reported no size this tool could ' +
      'read for at least one of them and a total over the rest would understate what the copy ' +
      'can come to occupy.'
    );
  }
  return `Together they come to ${(sizes as number[]).reduce((sum, size) => sum + size, 0)}.`;
}

function unnamedZvolSentence(disks: VmCloneDisk[]): string {
  if (disks.every((disk) => disk.zvolNamed)) return '';
  return (
    ' AT LEAST ONE OF THOSE NAMED NO ZVOL, and a `DISK` device NEED NOT BE ZVOL-BACKED — it can ' +
    'be a host block device attached to the machine, which this API declares the same way. ' +
    'WHETHER A CLONE COPIES ANYTHING FOR ONE IS (unconfirmed) HERE.'
  );
}

function unreadDevicesSentence(count: number): string {
  if (count === 0) return '';
  return (
    ` ${plural(count, 'device')} on this machine could be NEITHER READ AS A DISK NOR RULED OUT ` +
    'AS ONE — a kind this tool has no mapping for, a configuration that was not a record, or a ' +
    'row the system attributed to no machine — SO ANY FIGURE ABOVE IS A FLOOR AND NOT A TOTAL. ' +
    'TrueNAS already defines a disk kind this tool does not map (`ISCSI_DISK`), and a device ' +
    'that could not be read is NOT a device the copy pays nothing for.'
  );
}

/** "No `DISK` device" is only claimed where every device was read. */
function noDiskSentence(unreadable: number): string {
  if (unreadable === 0) {
    return (
      'The system listed no `DISK` device for this virtual machine when this plan was made, so ' +
      'no zvol of its own is expected to be copied.'
    );
  }
  return (
    'THE SYSTEM LISTED NO DEVICE THIS TOOL COULD READ AS A `DISK`, AND WHETHER THIS MACHINE HAS ' +
    'ONE IS NOT ESTABLISHED HERE — some of what it listed could be neither read as a disk nor ' +
    'ruled out as one, which is stated below.'
  );
}

/** An unread device list must never read as "no disks". */
function vmCloneSpaceSentence(disks: VmCloneDisks): string {
  if (disks.error !== null) {
    return (
      'WHAT THE COPY WILL OCCUPY IS NOT ESTABLISHED HERE: the devices of this virtual machine ' +
      `could not be listed when this plan was made (${disks.error}), so the disks that would be ` +
      'copied were never read and NO SIZE FOR THEM IS STATED — which is not the same answer as ' +
      'a machine with no disks.'
    );
  }
  if (disks.disks.length === 0 && disks.files.length === 0) {
    if (disks.unreadable === 0) {
      return (
        'THE SYSTEM LISTED NO DISK DEVICE FOR THIS VIRTUAL MACHINE when this plan was made — ' +
        'neither a `DISK` nor a file-backed `RAW`, and every other device it listed is a kind ' +
        'this API declares with no zvol in it — so there is no disk here for the call to copy ' +
        'and no pool space is expected to go on one. THAT READING IS FROM PLAN TIME AND IS NOT ' +
        'RE-CHECKED when the call runs.'
      );
    }
    return (
      'WHAT THE COPY WILL OCCUPY IS NOT ESTABLISHED HERE: the system listed no device this tool ' +
      `could read as a disk, and ${plural(disks.unreadable, 'device')} it did list could ` +
      'NEITHER BE READ AS ONE NOR RULED OUT AS ONE — a kind this tool has no mapping for, a ' +
      'configuration that was not a record, or a row the system attributed to no machine. THAT ' +
      'IS NOT THE SAME ANSWER AS A MACHINE WITH NO DISKS.'
    );
  }
  const diskPart =
    disks.disks.length === 0
      ? noDiskSentence(disks.unreadable)
      : 'THE SPACE THE COPY IS EXPECTED TO OCCUPY IS THE SIZE OF THE DISKS IT COPIES. The ' +
        `system listed ${plural(disks.disks.length, '`DISK` device')} for it: ` +
        `${disks.disks.map(diskPhrase).join(', ')}. ${diskTotalPhrase(disks.disks)} THE API ` +
        'DECLARES NO UNIT FOR THOSE NUMBERS and none is asserted here, so they are reported as ' +
        'the system spelled them and are not to be converted. They are the sizes the DISKS ARE ' +
        'DECLARED AT, and WHETHER THE COPY TAKES THAT SPACE AT ONCE OR TAKES IT AS IT DIVERGES ' +
        'FROM THE SOURCE IS (unconfirmed) HERE: nothing on this API says which and it was not ' +
        `read off a live system.${unnamedZvolSentence(disks.disks)}`;
  const filePart =
    disks.files.length === 0
      ? ''
      : ` IT ALSO HAS ${plural(disks.files.length, 'file-backed `RAW` disk device')} — ` +
        `${disks.files.map(rawDiskPhrase).join(', ')} — AND WHAT A CLONE DOES WITH ONE IS ` +
        '(unconfirmed) HERE: nothing on this API says whether the image file is copied, shared ' +
        'with the source, or left out of the clone, so its size is NOT counted above and a ' +
        'clone that ends up sharing that file with the source is NOT ruled out.';
  return `${diskPart}${filePart}${unreadDevicesSentence(disks.unreadable)}`;
}

const CLONE_COMPOSITION =
  'A CLONE IS NOT ONLY A COPY OF THE CONFIGURATION. It copies the virtual machine record, ' +
  'every device attached to it, AND THE ZVOLS BEHIND ITS DISK DEVICES — so the new machine ' +
  'gets disks of its own holding what the source VM had, and the pool pays for them. NONE OF ' +
  'THAT IS ON THIS API: `vm.clone` takes the id and an optional name, answers a bare boolean, ' +
  'and states none of it — the account is read from the TrueNAS implementation and is NOT ' +
  'something this catalog can check.';

function vmCloneNameSentence(args: VmCloneArgs): string {
  if (args.name !== null) {
    return (
      `The clone is created under the name you gave, "${args.name}". THIS PLAN DOES NOT CHECK ` +
      'whether a virtual machine of that name already exists, and what the middleware does with ' +
      'one that does is (unconfirmed) here.'
    );
  }
  return (
    'NO NAME WAS GIVEN, SO THE MIDDLEWARE DERIVES ONE from the source VM\'s own name. WHAT IT ' +
    'DERIVES IS (unconfirmed) HERE: nothing on this API surface states the rule, and it was not ' +
    'read off a live system — so the name this clone ends up with is NOT predictable from this ' +
    'plan. It is read back afterwards and reported as `clone_name`; pass `name` to choose it.'
  );
}

/** Empty unless RUNNING; an unreadable state is already said by {@link vmStateSentence}. */
function vmCloneRunningSentence(reading: VmPowerReading): string {
  if (reading.state !== 'RUNNING') return '';
  return (
    ' IT READ AS `RUNNING` WHEN THIS PLAN WAS MADE. Whether the middleware accepts a clone of a ' +
    'running machine, and what the copied disks hold if it does — a running guest has writes it ' +
    'has not flushed — is (unconfirmed) here: nothing on this API says, and it was not read off ' +
    'a live system. This plan neither refuses such a machine nor promises the call is accepted.'
  );
}

export const vmClone: MutatingTool = {
  name: 'vm_clone',
  description:
    'Copies one virtual machine on a TrueNAS system — its configuration, its ' +
    'devices, and the zvols behind its disks — into a new virtual machine. ' +
    'Two-phase: called without a confirmation_token it returns a plan for user ' +
    'approval; called with one it makes the copy. ONLY THE ' +
    'LIBVIRT-BACKED VMs CAN BE CLONED HERE — the ones `vms_list` reports with ' +
    "`source` `vm`. `vm` is that entry's numeric `id` on the system being " +
    'targeted, AND IT NAMES THE MACHINE THAT IS COPIED, which this tool does ' +
    'not change; AN ENTRY WHOSE `source` IS `virt_instance` HAS A STRING id AND ' +
    'IS A DIFFERENT STACK THIS TOOL CANNOT REACH, and passing one is an error ' +
    'saying so. PLANNING AGAINST AN id NO VIRTUAL MACHINE HAS FAILS naming that ' +
    'id, so an approved plan is always about a machine that existed when it was ' +
    'made. THIS COPIES MORE THAN A CONFIGURATION: the clone gets the devices ' +
    'attached to the source and ZVOLS OF ITS OWN BEHIND ITS DISKS, so IT ' +
    'CONSUMES POOL SPACE, and the plan names the disks it read and what they ' +
    'come to — or says outright that it could not read them, which is not the ' +
    'same answer as a machine with no disks. WHERE A DEVICE COULD BE NEITHER ' +
    'READ AS A DISK NOR RULED OUT AS ONE THE PLAN SAYS ITS FIGURE IS A FLOOR ' +
    'RATHER THAN A TOTAL, and a `DISK` device that named no zvol is named as ' +
    'that rather than counted as one. NEITHER THAT ACCOUNT NOR THE ' +
    'NAMING RULE BELOW IS ON THIS API SURFACE — `vm.clone` takes the id and an ' +
    'optional name and answers a bare boolean — SO BOTH ARE READ FROM THE ' +
    'TRUENAS IMPLEMENTATION AND ARE NOT SOMETHING THIS CATALOG CAN CHECK. ' +
    '`name` is the name to give the clone. OMITTED, THE MIDDLEWARE DERIVES ONE ' +
    "FROM THE SOURCE VM'S NAME, AND WHAT IT DERIVES IS (unconfirmed) HERE: the " +
    'rule is not stated by this API and was not read off a live system, so the ' +
    'name is not predictable before the call — `clone_name` is what it actually ' +
    'ended up with. THE RESULT IDENTIFIES THE CLONE BY RE-READING AND NOT BY ' +
    'TRUSTING THE ANSWER: `vm.clone` returns a bare `true` or `false` that does ' +
    'not name what it made, so this tool lists every virtual machine on the ' +
    '`vm` stack immediately before the call and again immediately after it, and ' +
    'THE CLONE IS THE id THE SECOND LISTING NAMED AND THE FIRST DID NOT. ' +
    '`clone_id` is that id and `clone_name` the name the second listing ' +
    'reported for it, null where the system reported none this tool could read. ' +
    '`clone_id` IS NULL WHENEVER EXACTLY ONE NEW MACHINE WAS NOT SEEN, and ' +
    '`new_vm_ids` is what separates the cases: it is every id the second ' +
    'listing named and the first did not, so an EMPTY list is two readings that ' +
    'showed no new machine — which is NOT proof the clone was not made, since ' +
    'a machine the system had not listed by the time of the second read looks ' +
    'the same — and a list of MORE THAN ONE is a system on which something else ' +
    'appeared as well, where this tool will not guess which is yours. ' +
    '`new_vm_ids` IS NULL WHERE EITHER LISTING COULD NOT BE READ, which is a ' +
    'third case and not an empty one, with `previous_read_error` and ' +
    '`resulting_read_error` naming why and null otherwise. The identification ' +
    'is over THE IDS THE SYSTEM REPORTED and a row carrying none is in neither ' +
    'listing. `call_result` is the boolean the call itself answered, null where ' +
    'it answered something else, AND IT IS NOT WHERE ANY OF THE ABOVE COMES ' +
    'FROM — a `true` beside a null `clone_id` is the call reporting success and ' +
    'this tool being unable to say what it made. `source_vm_id` is the machine ' +
    'that was copied and `source_vm_name` the name the FIRST listing gave it, ' +
    'with `source_lookup` saying what that listing did: `FOUND`, `NOT_FOUND` ' +
    'for a listing that completed and did not name it, `UNREADABLE` for one ' +
    'that failed. `requested_name` is the name you asked for, null where you ' +
    'asked for none. THE CALL IS MADE WHATEVER EITHER LISTING SAID AND NOTHING ' +
    'BRANCHES ON EITHER, because what runs must be what was approved — and a ' +
    'listing that failed after the call is not a failed call: the clone was ' +
    'made and this tool simply could not establish what. NOTHING IN THIS ' +
    'CATALOG DELETES THE CLONE, OR ITS ZVOLS, OR THE SOURCE MACHINE. ' +
    "`destructiveness` is `reversible` because the operation destroys nothing " +
    'ITSELF — it adds a machine — and that MUST NOT be read as "this catalog ' +
    'can undo it": undoing a clone means deleting a VM and the zvols behind its ' +
    'disks, and there is no tool here that does either. The TrueNAS web ' +
    'interface is where a clone is removed. THIS TOOL DOES NOT START THE CLONE ' +
    '(`vm_start` does), does not create, change or delete a virtual machine, ' +
    'and does not clone a legacy incus-backed VM.',
  inputSchema: {
    type: 'object',
    properties: {
      vm: {
        type: 'integer',
        description:
          "The virtual machine to copy, by its numeric `id` as `vms_list` " +
          'reports it for an entry whose `source` is `vm`, on the system being ' +
          'targeted. This machine is read and copied; it is not changed.',
      },
      name: {
        type: 'string',
        minLength: 1,
        description:
          'The name to give the clone. Omitted, the middleware derives one ' +
          "from the source VM's name by a rule this API does not state — " +
          '`clone_name` in the result is the name it actually got.',
      },
    },
    required: ['vm'],
  },
  requiredRole: Role.Full,
  mutating: true,
  // Nothing in this catalog deletes the clone or its zvols; the description says so.
  destructiveness: 'reversible',
  // An id means a different VM on every system.
  singleSystem: true,
  normalizeArgs(rawArgs) {
    const args = parseVmCloneArgs(rawArgs);
    return { vm: args.id, name: args.name };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const args = parseVmCloneArgs(rawArgs);
    const reading = await readVmPower(ctx, args.id);
    if (!reading.listed) {
      throw new Error(
        `No virtual machine with id ${args.id} on the \`vm\` stack of this system — ${VM_IDS_FROM}`,
      );
    }
    const disks = await readVmCloneDisks(ctx, args.id);
    return [
      {
        method: 'vm.query',
        params: vmListingParams(),
        description:
          'List every virtual machine on the `vm` stack of this system, to record which ' +
          'machines existed before this call. Changes nothing. THIS SAME READ IS MADE AGAIN ' +
          'IMMEDIATELY AFTER THE CALL — it is listed once because it is one call made twice — ' +
          'and THE CLONE IS IDENTIFIED AS THE MACHINE THE SECOND LISTING NAMES AND THE FIRST ' +
          'DID NOT, because `vm.clone` answers a bare boolean that does not say what it made.',
      },
      {
        method: 'vm.clone',
        params: vmCloneParams(args),
        description:
          `Clone ${describeVm(reading, args.id)}, which is READ AND COPIED AND NOT CHANGED. ` +
          `${vmStateSentence(reading)}${vmCloneRunningSentence(reading)} ${CLONE_COMPOSITION} ` +
          `${vmCloneSpaceSentence(disks)} ${vmCloneNameSentence(args)} NOTHING IN THIS CATALOG ` +
          'DELETES THE MACHINE THIS MAKES, OR THE ZVOLS BEHIND ITS DISKS.',
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const args = parseVmCloneArgs(rawArgs);
    const previous = await attemptVmListing(ctx);
    // Unconditional, whatever the listing said.
    const answered: unknown = await firstValueFrom(
      ctx.system.client.api.call('vm.clone', vmCloneParams(args)),
    );
    const resulting = await attemptVmListing(ctx);
    const appeared = appearedVmIds(previous.listing, resulting.listing);
    // With two new machines there is no telling which this call made.
    const cloneId = appeared !== null && appeared.length === 1 ? appeared[0] : null;
    return {
      source_vm_id: args.id,
      source_vm_name: previous.listing?.get(args.id) ?? null,
      source_lookup: sourceLookupOf(previous, args.id),
      requested_name: args.name,
      // The only field read off the answer; the rest are read back from the system.
      call_result: booleanOrNull(answered),
      previous_read_error: previous.error,
      resulting_read_error: resulting.error,
      new_vm_ids: appeared,
      clone_id: cloneId,
      clone_name: cloneId === null ? null : (resulting.listing?.get(cloneId) ?? null),
    };
  },
};

/*
 * vm_create: `vm.create` takes no devices on this surface, so each device is
 * its own `vm.device.create` naming the id the first call answers with. Once
 * the machine exists a failed device call is data, not an exception, and
 * nothing is rolled back (no tool here deletes a VM or zvol). Plan-time checks
 * refuse what the device calls would be refused for, so a half-made machine
 * stays rare. `autostart` and `ensure_display_device` are always sent false:
 * left stopped, and no display device with a console password.
 */

type VmCreateFields = CallParams<ApiSurface, 'vm.create'>[0];

export type VmDeviceCreateFields = CallParams<ApiSurface, 'vm.device.create'>[0];

type VmBootloader = NonNullable<VmCreateFields['bootloader']>;

const VM_BOOTLOADERS: Record<VmBootloader, true> = { UEFI: true, UEFI_CSM: true };

export type VmDiskBus = NonNullable<Extract<VmDeviceCreateFields['attributes'], { dtype: 'DISK' }>['type']>;

export const VM_DISK_BUSES: Record<VmDiskBus, true> = { AHCI: true, VIRTIO: true };

export type VmNicType = NonNullable<Extract<VmDeviceCreateFields['attributes'], { dtype: 'NIC' }>['type']>;

export const VM_NIC_TYPES: Record<VmNicType, true> = { E1000: true, VIRTIO: true };

type VmBootOrder = 'disk_first' | 'cdrom_first';

const VM_BOOT_ORDERS: Record<VmBootOrder, true> = { disk_first: true, cdrom_first: true };

// The middleware's `RE_NAME` (`plugins/vm/crud.py`), which `vm.create` checks.
const VM_NAME = /^[A-Za-z0-9_]+$/;

// The middleware's pattern for a NIC's `mac`.
export const VM_NIC_MAC = /^([0-9A-Fa-f]{2}[:-]?){5}[0-9A-Fa-f]{2}$/;

// A warning threshold, not a ZFS limit.
const ZVOL_FREE_FLOOR = 0.2;

const ZVOL_FREE_FLOOR_PERCENT = `${ZVOL_FREE_FLOOR * 100}%`;

interface VmCreateArgs {
  name: string;
  description: string | null;
  vcpus: number;
  cores: number;
  threads: number;
  /** Null where none is named: TrueNAS's default applies. */
  cpuMode: VmCpuMode | null;
  /** Null where none is named; only ever set with CUSTOM. */
  cpuModel: string | null;
  /** No unit asserted; see {@link vmMemorySentence}. */
  memory: number;
  bootloader: VmBootloader | null;
  zvolName: string;
  /** Bytes: a ZFS volume size is counted in nothing else. */
  zvolVolsize: number;
  nicAttach: string;
  isoPath: string | null;
  diskBus: VmDiskBus;
  nicType: VmNicType;
  nicMac: string | null;
  /** Null where there is no CD-ROM to order the disk against. */
  bootOrder: VmBootOrder | null;
}

export function choiceArg<T extends string, F extends T | null>(
  args: Record<string, unknown>,
  key: string,
  choices: Record<T, true>,
  fallback: F,
): T | F {
  const value = args[key];
  if (value == null) return fallback;
  if (typeof value !== 'string' || !Object.hasOwn(choices, value)) {
    throw new Error(`"${key}" must be one of ${Object.keys(choices).join(', ')}`);
  }
  return value as T;
}

export function countArg(args: Record<string, unknown>, key: string, fallback: number | null): number {
  const value = args[key];
  if (value == null && fallback !== null) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`"${key}" ${fallback === null ? 'is required and ' : ''}must be a whole number, 1 or more`);
  }
  return value;
}

/** Empty text is refused, not read as none. */
export function textArg(args: Record<string, unknown>, key: string, required: boolean): string | null {
  const value = args[key];
  if (value == null && !required) return null;
  if (typeof value !== 'string' || value === '') {
    throw new Error(`"${key}" ${required ? 'is required and ' : ''}must be non-empty text`);
  }
  return value;
}

/**
 * `nic_mac` in lower case with colons, the one spelling libvirt parses.
 * TrueNAS 25.10's API accepts the others without rewriting them, so one could
 * stop the machine from starting; 27's accepts colons only (read from the
 * middleware, unconfirmed on a live system).
 */
export function macArg(args: Record<string, unknown>): string | null {
  const mac = textArg(args, 'nic_mac', false);
  if (mac === null) return null;
  if (!VM_NIC_MAC.test(mac)) {
    throw new Error(`"nic_mac" must be six two-digit hex bytes, such as "00:a0:98:11:22:33"; "${mac}" is not`);
  }
  return plainMac(mac);
}

export function plainMac(mac: string): string {
  const digits = mac.replace(/[:-]/g, '').toLowerCase();
  return (digits.match(/../g) ?? []).join(':');
}

/** Out-of-scope fields are refused by name; dropped silently they would look applied. */
function parseVmCreateArgs(args: Record<string, unknown>): VmCreateArgs {
  refuseArgs(
    args,
    ['autostart', 'ensure_display_device'],
    'this tool always sends false for it, so the machine is left stopped and no display device is asked for',
  );
  refuseArgs(
    args,
    [
      'cpuset',
      'nodeset',
      'pin_vcpus',
      'command_line_args',
      'trusted_platform_module',
      'enable_secure_boot',
    ],
    'CPU pinning, extra command-line arguments, secure boot and TPM are outside what this tool sets',
  );
  refuseArgs(
    args,
    ['devices', 'path', 'zvol', 'display', 'pptdev', 'usb'],
    'the only devices made are one disk on a NEW zvol, one NIC and an optional CDROM; an existing zvol or ' +
      'file as a disk, a display device and passthrough are not. `vm_device_add` attaches an existing zvol, or ' +
      'another disk or NIC, once the machine is made',
  );
  const name = textArg(args, 'name', true) as string;
  if (!VM_NAME.test(name)) {
    throw new Error(
      `"name" may hold only letters, digits and "_": TrueNAS refuses any other character in a virtual ` +
        `machine's name, such as "-" or a space, so "${name}" would be refused when the machine is made`,
    );
  }
  const description = textArg(args, 'description', false);
  const zvolName = textArg(args, 'zvol_name', true) as string;
  checkNewDatasetName(zvolName, 'zvol', 'tank/vms/runner-disk');
  const bootloader = args['bootloader'];
  if (bootloader != null && (typeof bootloader !== 'string' || !Object.hasOwn(VM_BOOTLOADERS, bootloader))) {
    throw new Error(`"bootloader" must be one of ${Object.keys(VM_BOOTLOADERS).join(', ')}`);
  }
  const rawIsoPath = textArg(args, 'iso_path', false);
  const isoPath = rawIsoPath === null ? null : plainPathArg(rawIsoPath, 'iso_path', '/mnt/tank/isos/installer.iso');
  if (isoPath === null && args['boot_order'] != null) {
    throw new Error('"boot_order" orders the disk against the CD-ROM, and no "iso_path" was given, so there is none');
  }
  const nicMac = macArg(args);
  const cpuMode = choiceArg(args, 'cpu_mode', VM_CPU_MODES, null);
  const cpuModel = textArg(args, 'cpu_model', false);
  checkModelMode(cpuMode, cpuModel);
  return {
    name,
    description,
    vcpus: countArg(args, 'vcpus', null),
    cores: countArg(args, 'cores', 1),
    threads: countArg(args, 'threads', 1),
    cpuMode,
    cpuModel,
    memory: countArg(args, 'memory', null),
    bootloader: (bootloader as VmBootloader | null | undefined) ?? null,
    zvolName,
    zvolVolsize: countArg(args, 'zvol_volsize', null),
    nicAttach: textArg(args, 'nic_attach', true) as string,
    isoPath,
    diskBus: choiceArg(args, 'disk_bus', VM_DISK_BUSES, 'AHCI'),
    nicType: choiceArg(args, 'nic_type', VM_NIC_TYPES, 'E1000'),
    nicMac,
    bootOrder: isoPath === null ? null : choiceArg(args, 'boot_order', VM_BOOT_ORDERS, 'cdrom_first'),
  };
}

function vmCreateRequested(args: VmCreateArgs): Record<string, unknown> {
  return {
    name: args.name,
    description: args.description,
    vcpus: args.vcpus,
    cores: args.cores,
    threads: args.threads,
    cpu_mode: args.cpuMode,
    cpu_model: args.cpuModel,
    memory: args.memory,
    bootloader: args.bootloader,
    zvol_name: args.zvolName,
    zvol_volsize: args.zvolVolsize,
    nic_attach: args.nicAttach,
    iso_path: args.isoPath,
    disk_bus: args.diskBus,
    nic_type: args.nicType,
    nic_mac: args.nicMac,
    boot_order: args.bootOrder,
  };
}

// `description` and `bootloader` are omitted when not given: neither is declared nullable.
// `cpu_mode` and `cpu_model` are too, so TrueNAS's own default applies, whatever a later version makes it.
function vmCreateParams(args: VmCreateArgs): CallParams<ApiSurface, 'vm.create'> {
  return [
    {
      name: args.name,
      ...(args.description === null ? {} : { description: args.description }),
      vcpus: args.vcpus,
      cores: args.cores,
      threads: args.threads,
      ...(args.cpuMode === null ? {} : { cpu_mode: args.cpuMode }),
      ...(args.cpuModel === null ? {} : { cpu_model: args.cpuModel }),
      memory: args.memory,
      ...(args.bootloader === null ? {} : { bootloader: args.bootloader }),
      autostart: false,
      ensure_display_device: false,
    },
  ];
}

type NewDeviceKind = 'DISK' | 'NIC' | 'CDROM';

interface NewDevice {
  kind: NewDeviceKind;
  attributes: VmDeviceCreateFields['attributes'];
  order: number;
}

/**
 * Without `boot_order` these are the orders the middleware gives a device sent
 * without one (`vm_device_crud.py`): CD-ROM 1000, disk 1001, anything else 1002.
 */
function deviceOrder(kind: NewDeviceKind, bootOrder: VmBootOrder | null): number {
  if (kind === 'NIC') return 1002;
  const first: NewDeviceKind = bootOrder === 'disk_first' ? 'DISK' : 'CDROM';
  return kind === first ? 1000 : 1001;
}

function newDevices(args: VmCreateArgs): NewDevice[] {
  const disk = {
    dtype: 'DISK',
    type: args.diskBus,
    create_zvol: true,
    zvol_name: args.zvolName,
    zvol_volsize: args.zvolVolsize,
  } as const;
  const nic = {
    dtype: 'NIC',
    type: args.nicType,
    nic_attach: args.nicAttach,
    ...(args.nicMac === null ? {} : { mac: args.nicMac }),
  } as const;
  const devices: NewDevice[] = [
    { kind: 'DISK', attributes: disk, order: deviceOrder('DISK', args.bootOrder) },
    { kind: 'NIC', attributes: nic, order: deviceOrder('NIC', args.bootOrder) },
  ];
  if (args.isoPath !== null) {
    devices.push({
      kind: 'CDROM',
      attributes: { dtype: 'CDROM', path: args.isoPath },
      order: deviceOrder('CDROM', args.bootOrder),
    });
  }
  return devices;
}

function deviceParams(vm: number, device: NewDevice): CallParams<ApiSurface, 'vm.device.create'> {
  return [{ vm, attributes: device.attributes, order: device.order }];
}

// Stands in for the machine id in a device step's params; it does not exist at plan time.
const VM_ID_PENDING = '(the id the vm.create call answers with)';

/**
 * Matched by `id` on the response: a dropped filter answers every dataset. A
 * failed read rejects.
 */
async function datasetNamed(ctx: ToolContext, name: string): Promise<Record<string, unknown> | null> {
  const rows = await firstValueFrom(
    ctx.system.client.api.query('pool.dataset.query', [['id', '=', name]], {
      extra: { retrieve_children: false, properties: [] },
    }),
  );
  return rows.map(recordOrNull).find((held) => held !== null && textOrNull(held['id']) === name) ?? null;
}

export async function plannedDatasetRead(
  ctx: ToolContext,
  name: string,
  what: string,
): Promise<Record<string, unknown> | null> {
  try {
    return await datasetNamed(ctx, name);
  } catch (reason) {
    throw new Error(
      `${what} "${name}" could not be read (pool.dataset.query failed: ${errorText(reason)}), so nothing is planned`,
    );
  }
}

/**
 * Fails the plan unless the parent exists and is not a volume and the name is
 * free. A failed read refuses too: the device call it guards comes after the
 * machine is made. An unreadable parent `type` does not refuse.
 */
export async function checkNewZvol(ctx: ToolContext, zvolName: string, taken: string): Promise<string> {
  const parent = zvolName.slice(0, zvolName.lastIndexOf('/'));
  const parentRow = await plannedDatasetRead(ctx, parent, 'Parent dataset');
  if (parentRow === null) {
    throw new Error(
      `Parent dataset "${parent}" of zvol "${zvolName}" does not exist on this system, and this tool does not ` +
        "create it — `storage_list_datasets` reports each dataset's `id`",
    );
  }
  if (textOrNull(parentRow['type']) === 'VOLUME') {
    throw new Error(`Parent dataset "${parent}" is a volume, and ZFS does not create a dataset under one`);
  }
  if ((await plannedDatasetRead(ctx, zvolName, 'Dataset')) !== null) {
    throw new Error(`A dataset named "${zvolName}" already exists on this system. ${taken}`);
  }
  return parent;
}

/** A listing that could not be read refuses, for {@link checkNewZvol}'s reason. */
export async function checkNicAttach(ctx: ToolContext, nicAttach: string): Promise<void> {
  let rows: unknown;
  try {
    rows = await firstValueFrom(ctx.system.client.api.query('interface.query'));
  } catch (reason) {
    throw new Error(
      `The network interfaces could not be listed (interface.query failed: ${errorText(reason)}), so whether ` +
        `"${nicAttach}" exists was not checked and nothing is planned`,
    );
  }
  if (!Array.isArray(rows)) {
    throw new Error(
      'The network interfaces could not be listed (the system answered with something other than a list), so ' +
        `whether "${nicAttach}" exists was not checked and nothing is planned`,
    );
  }
  if (!rows.some((row) => textOrNull(recordOrNull(row)?.['name']) === nicAttach)) {
    throw new Error(
      `The system lists no network interface named "${nicAttach}" — \`network_interfaces\` reports each ` +
        "interface's `name`, which is what `nic_attach` takes",
    );
  }
}

/** Refuses a failed stat or a directory; an unreadable `type` does not refuse. */
export async function checkIsoPath(ctx: ToolContext, isoPath: string): Promise<string | null> {
  let answer: unknown;
  try {
    answer = await firstValueFrom(ctx.system.client.api.call('filesystem.stat', [isoPath]));
  } catch (reason) {
    throw new Error(
      `The ISO path "${isoPath}" could not be read (filesystem.stat failed: ${errorText(reason)}), so nothing is ` +
        'planned',
    );
  }
  const type = textOrNull(recordOrNull(answer)?.['type']);
  if (type === 'DIRECTORY') {
    throw new Error(`The ISO path "${isoPath}" is a directory, and a CDROM device holds an image file`);
  }
  return type;
}

interface PoolSpace {
  size: number | null;
  free: number | null;
  error: string | null;
}

/** A supporting read: its failure is stated, never fails the plan. */
export async function readPoolSpace(ctx: ToolContext, pool: string): Promise<PoolSpace> {
  try {
    const rows = await firstValueFrom(ctx.system.client.api.query('pool.query', [['name', '=', pool]]));
    const row = rows.find((candidate) => textOrNull(candidate.name) === pool);
    if (row === undefined) return { size: null, free: null, error: `the system listed no pool named "${pool}"` };
    return { size: numberOrNull(row.size), free: numberOrNull(row.free), error: null };
  } catch (reason) {
    return { size: null, free: null, error: errorText(reason) };
  }
}

const ZVOL_RESERVATION_UNCONFIRMED =
  'Whether a zvol made this way reserves its whole size at once or takes space as it is written is ' +
  '(unconfirmed) here: nothing on this API says, and it was not read off a live system.';

/**
 * Larger than the free space is warned, not refused: whether the middleware
 * refuses depends on the unconfirmed reservation behaviour. `ifRefused` says
 * what a refusal would cost.
 */
export function zvolSpaceSentence(pool: string, volsize: number, space: PoolSpace, ifRefused: string): string {
  const asked = `The zvol is ${bytesText(volsize)}`;
  if (space.error !== null || space.free === null) {
    return (
      `${asked}. THE FREE SPACE OF POOL "${pool}" COULD NOT BE READ ` +
      `(${space.error ?? 'the system reported no `free` this tool could read'}), so whether it fits is NOT ` +
      'established here.'
    );
  }
  const against = `${asked}, against ${bytesText(space.free)} free on pool "${pool}".`;
  if (volsize > space.free) {
    return (
      `${against} THE ZVOL IS LARGER THAN THE POOL'S FREE SPACE. ${ZVOL_RESERVATION_UNCONFIRMED} If it does, ` +
      ifRefused
    );
  }
  const left = space.free - volsize;
  if (space.size === null) {
    return (
      `${against} Taking its whole size it would leave ${bytesText(left)} free; the pool's own size could not ` +
      `be read, so whether that is under ${ZVOL_FREE_FLOOR_PERCENT} of it is not stated. ` +
      ZVOL_RESERVATION_UNCONFIRMED
    );
  }
  const share =
    left < space.size * ZVOL_FREE_FLOOR
      ? `TAKING ITS WHOLE SIZE IT WOULD LEAVE ${bytesText(left)} FREE, UNDER ${ZVOL_FREE_FLOOR_PERCENT} OF THE ` +
        `POOL'S ${bytesText(space.size)}.`
      : `Taking its whole size it would leave ${bytesText(left)} free of the pool's ${bytesText(space.size)}.`;
  return `${against} ${share} ${ZVOL_RESERVATION_UNCONFIRMED}`;
}

/** TrueNAS's default is read from the middleware's `vm.create` model, 25.10 to 28.0, not from the system. */
function cpuModeSentence(args: VmCreateArgs): string {
  if (args.cpuMode === null) {
    return (
      "No `cpu_mode` is sent, so TrueNAS's default applies: currently CUSTOM with no model (read from the TrueNAS " +
      `implementation, not from this system). ${guestCpuSentence('CUSTOM', 'none')} \`cpu_mode\` HOST-PASSTHROUGH ` +
      "gives the guest this system's own CPU instead."
    );
  }
  const model = args.cpuModel === null ? 'none' : `"${args.cpuModel}"`;
  return `\`cpu_mode\` ${args.cpuMode}. ${guestCpuSentence(args.cpuMode, model)}`;
}

function cpuCaution(args: VmCreateArgs): string | undefined {
  const generic = args.cpuModel === null && (args.cpuMode === null || args.cpuMode === 'CUSTOM');
  return generic ? GENERIC_CPU_CAUTION : undefined;
}

function vmCpuSentence(args: VmCreateArgs): string {
  return (
    `${plural(args.vcpus, 'virtual socket')} of ${plural(args.cores, 'core')} of ` +
    `${plural(args.threads, 'thread')}, which the machine sees as ${args.vcpus * args.cores * args.threads} ` +
    'vCPUs and `vms_list` reports as its `vcpus`'
  );
}

/**
 * No unit asserted: MiB is TrueNAS's documented unit but not on this surface,
 * so the plan attributes the reading to `vms_list`.
 */
function vmMemorySentence(memory: number): string {
  return (
    `\`memory\` ${memory}, sent as given — \`vms_list\` reads this field as MiB, which is TrueNAS's documented ` +
    'unit for it and is NOT on this API surface (unconfirmed)'
  );
}

function vmBootloaderSentence(bootloader: VmBootloader | null): string {
  return bootloader === null
    ? 'No `bootloader` is sent, so the system\'s default is used; this API surface does not state which it is.'
    : `\`bootloader\` ${bootloader}.`;
}

export function diskBusSentence(bus: VmDiskBus): string {
  return bus === 'VIRTIO'
    ? '`type` VIRTIO, a paravirtual disk: THE GUEST SEES IT ONLY WITH A VIRTIO DRIVER, which an installer ' +
        "without one (Windows's, for one) does not have; `disk_bus` AHCI is an emulated SATA controller instead."
    : '`type` AHCI, an emulated SATA controller.';
}

export function nicSentence(args: Pick<VmCreateArgs, 'nicType' | 'nicMac'>): string {
  const model =
    args.nicType === 'VIRTIO'
      ? '`type` VIRTIO, a paravirtual card the guest needs a virtio driver for.'
      : '`type` E1000, an emulated Intel card.';
  const mac =
    args.nicMac === null
      ? 'Its MAC address is generated by the middleware and read back off the answer, not predicted here.'
      : `Its MAC address is ${args.nicMac}; whether anything else on the network already uses it is ` +
        'NOT checked.';
  return `${model} ${mac}`;
}

function bootOrderSentence(bootOrder: VmBootOrder): string {
  const [first, second] = bootOrder === 'disk_first' ? ['disk', 'CD-ROM'] : ['CD-ROM', 'disk'];
  const after =
    bootOrder === 'disk_first'
      ? 'Under UEFI the firmware usually passes over a disk with nothing bootable on it, so a new machine still ' +
        'reaches the CD-ROM (unconfirmed on a live system).'
      : 'THE MACHINE TRIES THE CD-ROM FIRST ON EVERY START, after the guest is installed too, until the order ' +
        'is changed.';
  return (
    `\`boot_order\` ${bootOrder} puts the ${first} before the ${second}. TrueNAS builds the machine from its ` +
    'stored devices, lowest `order` first, each time it starts, so this holds from its first `vm_start` and ' +
    'after a `vm_restart`, which stops and starts it (read from the TrueNAS implementation, unconfirmed on a ' +
    `live system); \`vm_device_order_set\` changes it later. ${after}`
  );
}

const VM_CREATE_PARTIAL =
  'THIS IS THE FIRST OF SEVERAL CALLS AND NOTHING IS ROLLED BACK: once it has answered the machine exists, and ' +
  'a device call below that fails leaves it with fewer devices than this plan names. That is reported, with ' +
  '`complete` false, and not undone; `vm_device_add` can add the missing device — NO TOOL IN THIS CATALOG DELETES A VIRTUAL MACHINE OR A ZVOL.';

const ON_THE_NEW_MACHINE =
  'on the machine the `vm.create` call above makes — `vm` is the id that call answers with, which does not ' +
  'exist until it has';

const NO_VM_ID =
  'not attempted: `vm.create` answered without an id this tool could read, so there was no machine to add it ' +
  'to. The machine may still exist — `vms_list` is how to check';

// Everything is read off the answer, never what was sent: a MAC left out is the middleware's to generate.
function createdDevice(kind: NewDeviceKind, answered: unknown): Record<string, unknown> {
  const row = recordOrNull(answered);
  const held = recordOrNull(row?.['attributes']) ?? {};
  const base = { kind, device_id: numberOrNull(row?.['id']), order: numberOrNull(row?.['order']) };
  switch (kind) {
    case 'DISK':
      return {
        ...base,
        disk_bus: textOrNull(held['type']),
        zvol_name: textOrNull(held['zvol_name']),
        zvol_volsize: numberOrNull(held['zvol_volsize']),
        path: textOrNull(held['path']),
      };
    case 'NIC':
      return {
        ...base,
        nic_type: textOrNull(held['type']),
        nic_attach: textOrNull(held['nic_attach']),
        mac: textOrNull(held['mac']),
      };
    case 'CDROM':
      return { ...base, path: textOrNull(held['path']) };
  }
}

const VM_CREATE_GUIDANCE =
  '`vm_id` is the id the `vm.create` call answered with — the numeric `id` `vms_list` reports for the new ' +
  'entry, whose `source` is `vm` — and `vm_name` and `autostart` are read off that same answer, each null ' +
  "where it carried none this tool could read. `requested` is what was asked for, under the arguments' own " +
  'names, with `nic_mac` as it was sent: lower case with colons. `created_devices` lists every device call that was answered, each with its `kind` (`DISK`, ' +
  '`NIC` or `CDROM`), the `device_id` and the `order` the answer named; a `DISK` also carries `disk_bus`, ' +
  '`zvol_name`, `zvol_volsize` and `path`, a `NIC` `nic_type`, `nic_attach` and `mac` — the MAC the device ' +
  'got, which the middleware generated where `nic_mac` was not given — and a `CDROM` `path`, each read off ' +
  'the answer, never copied from what was sent, and null where the answer carried none. `failed_devices` lists ' +
  'every device that was not made, with its `kind` and the `error` that stopped it. `complete` is true only ' +
  'where the id was read and every device was made. WHERE `complete` IS FALSE THE MACHINE STILL EXISTS, with ' +
  'fewer devices than were asked for (`vm_device_add` can add a missing one): nothing is rolled back, and no tool in this catalog deletes a virtual ' +
  'machine or a zvol. A null `vm_id` is the call answering without an id this tool could read, so no device ' +
  'was attempted — it is NOT evidence that no machine was made; `vms_list` is how to check.';

export const vmCreate: MutatingTool = {
  name: 'vm_create',
  description:
    'Creates one new virtual machine on the libvirt-backed `vm` stack of a TrueNAS system ' +
    'with one disk on a NEW zvol, one network interface and optionally one CD-ROM holding an ' +
    'ISO, and LEAVES IT STOPPED. Two-phase: without a confirmation_token it returns a plan for user ' +
    'approval; with one it makes the VM. `name` takes letters, digits and _ only, as TrueNAS requires. ' +
    '`vcpus`, `cores` and `threads` are sockets, cores per socket and threads per core; the machine sees their ' +
    "product. `cpu_mode` omitted is TrueNAS's default, currently a generic CPU SOME CURRENT GUESTS WILL NOT BOOT ON: " +
    "use HOST-PASSTHROUGH, the system's own CPU, for most, or CUSTOM with a `cpu_model` if it may move to " +
    'other hardware. `memory` CARRIES NO UNIT: `vms_list` reads it as MiB (unconfirmed). ' +
    "`bootloader` omitted is the system's default. `zvol_name`'s " +
    'PARENT DATASET MUST EXIST AND THE NAME MUST NOT. `zvol_volsize` is bytes, and THE PLAN STATES IT AGAINST ' +
    "THE POOL'S FREE SPACE. `disk_bus` defaults to AHCI, emulated SATA; VIRTIO, which needs a virtio driver, " +
    'suits a Linux guest. `nic_type` defaults to E1000; `nic_mac` omitted is ' +
    'generated. `boot_order`, with `iso_path`, puts the CD-ROM (the default) or the disk ' +
    'first. `nic_attach` must be an interface `network_interfaces` names, and `iso_path` a file ' +
    '`filesystem.stat` reads. Checks are made at plan time and NOT AGAIN. `autostart` AND ' +
    '`ensure_display_device` ARE ALWAYS false: it does not start now or at boot (`vm_start` ' +
    'starts it), and has no display device. An existing zvol as a disk (`vm_device_add` attaches one), a ' +
    'display, passthrough, CPU pinning, command-line arguments, secure boot and TPM are refused by ' +
    'name. THIS IS TWO TO FOUR CALLS — `vm.create`, then one `vm.device.create` per device — AND A DEVICE ' +
    'CALL THAT FAILS AFTER THE MACHINE EXISTS DOES NOT FAIL THE TOOL AND IS NOT ROLLED BACK; the result says ' +
    'what was made. `destructiveness` is `reversible` as nothing is deleted or changed, but undoing it ' +
    'means deleting a machine and a zvol, and NO TOOL HERE DOES EITHER.',
  resultGuidance: VM_CREATE_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        pattern: VM_NAME.source,
        description: 'The name of the new virtual machine: letters, digits and _ only.',
      },
      description: { type: 'string', minLength: 1, description: 'A description stored on the machine.' },
      vcpus: { type: 'integer', minimum: 1, description: 'Virtual sockets.' },
      cores: { type: 'integer', minimum: 1, default: 1, description: 'Cores per socket. Default 1.' },
      threads: { type: 'integer', minimum: 1, default: 1, description: 'Threads per core. Default 1.' },
      cpu_mode: {
        type: 'string',
        enum: Object.keys(VM_CPU_MODES),
        description:
          "The guest's CPU: the system's own, one modelled on it, or CUSTOM. Omitted, none is sent and TrueNAS's " +
          'default applies, currently CUSTOM with no model.',
      },
      cpu_model: {
        type: 'string',
        minLength: 1,
        description:
          'Only with `cpu_mode` CUSTOM: a CPU model the system offers; the plan fails for another, naming those ' +
          'it does. Omitted with CUSTOM, the guest gets a basic generic CPU.',
      },
      memory: {
        type: 'integer',
        minimum: 1,
        description:
          'Memory, sent as given. `vms_list` reads this field as MiB, which is (unconfirmed) on this API.',
      },
      bootloader: {
        type: 'string',
        enum: Object.keys(VM_BOOTLOADERS),
        description: "The bootloader. Omitted, the system's default is used.",
      },
      zvol_name: {
        type: 'string',
        minLength: 1,
        description: 'The new zvol\'s full name, e.g. "tank/vms/runner-disk"; its parent must exist and it must not.',
      },
      zvol_volsize: { type: 'integer', minimum: 1, description: "The new zvol's size in bytes." },
      nic_attach: {
        type: 'string',
        minLength: 1,
        description: 'The host interface the NIC is attached to, by the `name` `network_interfaces` reports.',
      },
      iso_path: {
        type: 'string',
        minLength: 1,
        description: 'An installer ISO on the system, e.g. "/mnt/tank/isos/installer.iso", added as a CDROM.',
      },
      disk_bus: {
        type: 'string',
        enum: Object.keys(VM_DISK_BUSES),
        default: 'AHCI',
        description: "The disk's controller. Default AHCI; VIRTIO for a Linux guest, TrueNAS included.",
      },
      nic_type: {
        type: 'string',
        enum: Object.keys(VM_NIC_TYPES),
        default: 'E1000',
        description: "The NIC's model. Default E1000.",
      },
      nic_mac: {
        type: 'string',
        pattern: VM_NIC_MAC.source,
        description: "The NIC's MAC address, e.g. \"00:a0:98:11:22:33\". Omitted, the system generates one.",
      },
      boot_order: {
        type: 'string',
        enum: Object.keys(VM_BOOT_ORDERS),
        description: 'Which of the CD-ROM and the disk the machine tries first; only with `iso_path`. Default cdrom_first.',
      },
    },
    required: ['name', 'vcpus', 'memory', 'zvol_name', 'zvol_volsize', 'nic_attach'],
  },
  requiredRole: Role.Full,
  mutating: true,
  // Nothing in this catalog deletes the new VM or zvol; the description says so.
  destructiveness: 'reversible',
  normalizeArgs(rawArgs) {
    return vmCreateRequested(parseVmCreateArgs(rawArgs));
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const args = parseVmCreateArgs(rawArgs);
    const parent = await checkNewZvol(
      ctx,
      args.zvolName,
      'This tool makes a NEW zvol and does not attach an existing one; `vm_device_add` does, on a machine already made',
    );
    await checkNicAttach(ctx, args.nicAttach);
    if (args.cpuModel !== null) await checkCpuModel(ctx, args.cpuModel, null);
    const isoType = args.isoPath === null ? null : await checkIsoPath(ctx, args.isoPath);
    const pool = args.zvolName.slice(0, args.zvolName.indexOf('/'));
    const space = await readPoolSpace(ctx, pool);
    const devices = newDevices(args);
    const describe: Record<NewDeviceKind, string> = {
      DISK:
        `Add a disk on a NEW zvol "${args.zvolName}", which this call creates, ${ON_THE_NEW_MACHINE}. Its parent ` +
        `"${parent}" exists and no dataset named "${args.zvolName}" does, as read when this plan was made. ` +
        `${diskBusSentence(args.diskBus)} ` +
        zvolSpaceSentence(
          pool,
          args.zvolVolsize,
          space,
          'THE DISK CALL IS REFUSED AFTER THE MACHINE HAS BEEN CREATED, which leaves the machine without its disk.',
        ),
      NIC:
        `Add a network interface attached to host interface "${args.nicAttach}", which \`network_interfaces\` ` +
        `listed when this plan was made, ${ON_THE_NEW_MACHINE}. ${nicSentence(args)}`,
      CDROM:
        `Add a CDROM device holding "${args.isoPath}", which \`filesystem.stat\` read ` +
        `${isoType === null ? 'without stating its type' : `as \`${isoType}\``} when this plan was made, ` +
        `${ON_THE_NEW_MACHINE}.${args.bootOrder === null ? '' : ` ${bootOrderSentence(args.bootOrder)}`}`,
    };
    return [
      {
        method: 'vm.create',
        params: vmCreateParams(args),
        description:
          `Create the virtual machine "${args.name}" on the \`vm\` stack: ${vmCpuSentence(args)}; ` +
          `${vmMemorySentence(args.memory)}. ${cpuModeSentence(args)} ${vmBootloaderSentence(args.bootloader)} \`autostart\` IS SENT AS ` +
          'false, so the machine is not started now and does not start when the system boots; `vm_start` ' +
          'starts it. `ensure_display_device` IS SENT AS false, so no display device, and so no console ' +
          `password, is asked for. ${VM_CREATE_PARTIAL}`,
        ...optionalCaution(cpuCaution(args)),
      },
      ...devices.map((device) => ({
        method: 'vm.device.create',
        params: [{ vm: VM_ID_PENDING, attributes: device.attributes, order: device.order }],
        description: `${describe[device.kind]} It is sent with \`order\` ${device.order}.`,
      })),
    ];
  },
  async execute(ctx, rawArgs) {
    const args = parseVmCreateArgs(rawArgs);
    // The one call whose rejection fails the tool: nothing has been made yet.
    const answered: unknown = await firstValueFrom(
      ctx.system.client.api.call('vm.create', vmCreateParams(args)),
    );
    const machine = recordOrNull(answered);
    const vmId = numberOrNull(machine?.['id']);
    const created: Record<string, unknown>[] = [];
    const failed: { kind: NewDeviceKind; error: string }[] = [];
    // No device depends on another, so each is attempted; failures are reported.
    for (const device of newDevices(args)) {
      if (vmId === null) {
        failed.push({ kind: device.kind, error: NO_VM_ID });
        continue;
      }
      try {
        const reply: unknown = await firstValueFrom(
          ctx.system.client.api.call('vm.device.create', deviceParams(vmId, device)),
        );
        created.push(createdDevice(device.kind, reply));
      } catch (reason) {
        failed.push({ kind: device.kind, error: errorText(reason) });
      }
    }
    return {
      vm_id: vmId,
      vm_name: textOrNull(machine?.['name']),
      autostart: booleanOrNull(machine?.['autostart']),
      requested: vmCreateRequested(args),
      created_devices: created,
      failed_devices: failed,
      complete: vmId !== null && failed.length === 0,
    };
  },
};

/*
 * vm_disk_image_import. Read from the middleware's `convert_disk`
 * (`plugins/vm/vm_device_convert.py`), not this surface: the direction is
 * decided by which path ends in an image format, the zvol must already exist,
 * and a zvol smaller than the image's virtual size is refused. So the zvol is
 * made first; a dataset of that name made after the plan makes the create
 * fail, so nothing is overwritten. The caller gives the size because
 * `vm.device.virtual_size` is not on this surface. Once the zvol exists a
 * failed conversion is data, and the zvol is not deleted.
 */

const VM_DISK_IMAGE_IMPORT_WATCH_MS = 30_000;

const VM_DISK_IMAGE_IMPORT_WATCH_SECONDS = VM_DISK_IMAGE_IMPORT_WATCH_MS / 1000;

// As `convert_disk` matches them: the source by case-sensitive `endswith` with
// no dot, the destination lower-cased with the dot.
const DISK_IMAGE_FORMATS = ['qcow2', 'qed', 'raw', 'vdi', 'vhdx', 'vmdk'] as const;

interface VmDiskImageImportArgs {
  imagePath: string;
  zvol: string;
  /** Bytes: a ZFS volume size. */
  zvolVolsize: number;
}

/** The location and ending checks are refusals `convert_disk` would make. */
function parseVmDiskImageImportArgs(args: Record<string, unknown>): VmDiskImageImportArgs {
  refuseArgs(
    args,
    ['source', 'destination'],
    'this tool builds both from `image_path` and `zvol`, so the direction cannot be reversed',
  );
  const imagePath = plainPathArg(textArg(args, 'image_path', true), 'image_path', '/mnt/tank/images/disk.qcow2');
  const under = imagePath.startsWith('/mnt/') ? imagePath.slice('/mnt/'.length) : null;
  if (under === null || !under.includes('/') || under.startsWith('/')) {
    throw new Error(
      `"image_path" must be a file under a pool's mountpoint, such as "/mnt/tank/images/disk.qcow2"; the ` +
        'middleware refuses any other location',
    );
  }
  if (!DISK_IMAGE_FORMATS.some((format) => imagePath.endsWith(format))) {
    throw new Error(
      `"${imagePath}" does not end in ${DISK_IMAGE_FORMATS.join(', ')}, in lower case, which is how the ` +
        'middleware recognises a disk image to import',
    );
  }
  const zvol = textArg(args, 'zvol', true) as string;
  checkNewDatasetName(zvol, 'zvol', 'tank/vms/imported-disk');
  if (DISK_IMAGE_FORMATS.some((format) => zvol.toLowerCase().endsWith(`.${format}`))) {
    throw new Error(
      `"${zvol}" ends like a disk image file, so the middleware would read both sides as images and refuse the ` +
        'conversion; name the zvol without that ending',
    );
  }
  return { imagePath, zvol, zvolVolsize: countArg(args, 'zvol_volsize', null) };
}

function vmDiskImageImportRequested(args: VmDiskImageImportArgs): Record<string, unknown> {
  return { image_path: args.imagePath, zvol: args.zvol, zvol_volsize: args.zvolVolsize };
}

// `sparse` is not sent; the middleware's default applies.
function zvolCreateParams(args: VmDiskImageImportArgs): CallParams<ApiSurface, 'pool.dataset.create'> {
  return [{ name: args.zvol, type: 'VOLUME', volsize: args.zvolVolsize }];
}

// The zvol is named by device path, which `convert_disk` strips to the dataset name.
function convertParams(args: VmDiskImageImportArgs): JobParams<ApiSurface, 'vm.device.convert'> {
  return [{ source: args.imagePath, destination: `/dev/zvol/${args.zvol}` }];
}

interface ImageStat {
  type: string | null;
  size: number | null;
}

/** Refuses a failed stat or a directory; an unreadable type or size does not refuse. */
async function checkImagePath(ctx: ToolContext, imagePath: string): Promise<ImageStat> {
  let answer: unknown;
  try {
    answer = await firstValueFrom(ctx.system.client.api.call('filesystem.stat', [imagePath]));
  } catch (reason) {
    throw new Error(
      `The image "${imagePath}" could not be read (filesystem.stat failed: ${errorText(reason)}), so nothing is ` +
        'planned',
    );
  }
  const held = recordOrNull(answer);
  const stat = { type: textOrNull(held?.['type']), size: numberOrNull(held?.['size']) };
  if (stat.type === 'DIRECTORY') {
    throw new Error(`The image "${imagePath}" is a directory, and only a disk image file can be converted`);
  }
  return stat;
}

/** Only a raw image's file size is its virtual size; for other formats the plan says so. */
function imageSizeSentence(args: VmDiskImageImportArgs, stat: ImageStat): string {
  const read =
    `\`filesystem.stat\` read "${args.imagePath}" ` +
    `${stat.type === null ? 'without stating its type' : `as \`${stat.type}\``} and ` +
    `${stat.size === null ? 'without a size this tool could read' : `${bytesText(stat.size)} long`} when this ` +
    'plan was made.';
  const refusal =
    "The middleware reads the image's VIRTUAL size itself, with `qemu-img info`, and REFUSES THE CONVERSION " +
    "where it is larger than the zvol's — AFTER THE ZVOL ABOVE HAS BEEN MADE, which leaves it in place, empty.";
  if (args.imagePath.endsWith('raw')) {
    return stat.size === null
      ? `${read} A raw image's virtual size is its file size, which was NOT read, so whether the zvol is large ` +
          `enough was NOT checked here. ${refusal}`
      : `${read} A raw image's virtual size is its file size. ${refusal}`;
  }
  return (
    `${read} That is the FILE's size, and for this format it is NOT the virtual size, which is not readable ` +
    `on this API surface: a compressed or sparse image can be far larger once converted. ${refusal}`
  );
}

/** The job's boolean answer, read only where the job is established to have ended. */
function convertResult(record: Record<string, unknown> | null, ended: boolean): { convert_result: boolean | null } {
  return { convert_result: ended ? booleanOrNull(record?.['result']) : null };
}

const VM_DISK_IMAGE_IMPORT_GUIDANCE =
  '`requested` is exactly what was asked for, under the arguments\' own names. `zvol_created` is true once ' +
  '`pool.dataset.create` has answered, and `zvol_id` is the `id` that answer named, null where it carried none ' +
  'this tool could read. `convert_error` is set where an ERROR WAS RAISED BEFORE ANY JOB NAMED THE REQUEST — ' +
  'the middleware refused the call, or the connection failed, in which case the conversion may still be ' +
  'running unnamed — and null otherwise. A null `job_id` beside a null `convert_error` is the watch ending ' +
  'before any job named the request: the conversion may be running, and this result cannot name it. `job_id`, `ended`, `succeeded`, ' +
  '`job_state`, `error` and `finished_at` describe the conversion job as the watch left it: `ended` is true ' +
  'only where the job was followed to its end inside `watched_seconds`, and `succeeded` is read from the ' +
  "job's state (`SUCCESS` or `FINISHED`) and is null where the job did not end inside the watch. A LARGE " +
  'IMAGE ROUTINELY OUTLIVES THE WATCH: `ended` false with a `job_id` is an ordinary answer, and ' +
  '`tasks_recent_runs` is where the job is followed after that. `convert_result` is the boolean the job ' +
  'answered with, null unless it ended, and it is NOT the outcome — `succeeded` is. `complete` is true only ' +
  'where the job ended and succeeded. WHERE `zvol_created` IS TRUE AND `complete` IS FALSE THE ZVOL STILL ' +
  'EXISTS, and no tool in this catalog deletes a zvol. `complete` false is NOT evidence the conversion ' +
  'failed: a job still going, or one followed to an end this tool could not read as success, can leave the ' +
  'zvol fully written, and `tasks_recent_runs` is how to check. ' +
  WATCH_ERROR_GUIDANCE;

export const vmDiskImageImport: MutatingTool = {
  name: 'vm_disk_image_import',
  description:
    'Converts one disk image file already on a TrueNAS system — qcow2, qed, raw, vdi, vhdx or vmdk — into a NEW ' +
    'zvol, so it can back a virtual machine. Two-phase: called without a confirmation_token it returns a plan for ' +
    'user approval; called with one it makes the zvol and starts the conversion. `image_path` must be a file ' +
    'under a pool\'s mountpoint ending in one of those six formats, in lower case, and `filesystem.stat` must ' +
    'read it. `zvol` is the new zvol\'s full name, such as "tank/vms/imported-disk": ITS PARENT DATASET MUST ' +
    'EXIST AND THE NAME MUST NOT, and either failing fails the plan, naming it. `zvol_volsize` is its size in ' +
    "bytes and MUST BE AT LEAST THE IMAGE'S VIRTUAL SIZE, which this API surface cannot read: for a raw image " +
    'that is the file size, and where `filesystem.stat` reports that size a smaller zvol fails the plan; for ' +
    'any other format the plan states the file size where it was read and says the virtual size can be ' +
    'larger. The plan states the zvol\'s size against the pool\'s free ' +
    'space. Every check is made when the plan is made and NOT AGAIN; a dataset of that name made in between ' +
    'makes the create call fail, so nothing is overwritten. THIS IS TWO CALLS — `pool.dataset.create`, then ' +
    '`vm.device.convert` as a background job — and THE MIDDLEWARE REQUIRES THE ZVOL TO EXIST BEFORE IT ' +
    'CONVERTS, which is why it is made first. That, and how the direction of the conversion is decided, are ' +
    'read from the TrueNAS middleware\'s implementation and are not stated on this API surface. A CONVERSION ' +
    'THAT FAILS AFTER THE ZVOL WAS MADE DOES NOT FAIL THE TOOL AND IS NOT ROLLED BACK: the result names the ' +
    'zvol and says what happened. `vm_device_add` then attaches the zvol to a machine. Converting into ' +
    'an existing zvol, exporting a zvol and getting an image onto the system are not done here. `destructiveness` is ' +
    '`reversible` because nothing is deleted or changed, and that MUST NOT be read as "this catalog can undo ' +
    'it": undoing this means deleting a zvol, and NO TOOL HERE DOES THAT.',
  resultGuidance: VM_DISK_IMAGE_IMPORT_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      image_path: {
        type: 'string',
        minLength: 1,
        description: 'The disk image on the system, e.g. "/mnt/tank/images/disk.qcow2".',
      },
      zvol: {
        type: 'string',
        minLength: 1,
        description: 'The new zvol\'s full name, e.g. "tank/vms/imported-disk"; its parent must exist and it must not.',
      },
      zvol_volsize: {
        type: 'integer',
        minimum: 1,
        description: "The new zvol's size in bytes; at least the image's virtual size.",
      },
    },
    required: ['image_path', 'zvol', 'zvol_volsize'],
  },
  requiredRole: Role.Full,
  mutating: true,
  // Nothing in this catalog deletes the new zvol; the description says so.
  destructiveness: 'reversible',
  normalizeArgs(rawArgs) {
    return vmDiskImageImportRequested(parseVmDiskImageImportArgs(rawArgs));
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const args = parseVmDiskImageImportArgs(rawArgs);
    const parent = await checkNewZvol(
      ctx,
      args.zvol,
      'This tool converts into a NEW zvol only; converting into an existing one overwrites whatever is on it',
    );
    const stat = await checkImagePath(ctx, args.imagePath);
    if (args.imagePath.endsWith('raw') && stat.size !== null && args.zvolVolsize < stat.size) {
      throw new Error(
        `The raw image "${args.imagePath}" is ${bytesText(stat.size)}, which is its virtual size, and ` +
          `"zvol_volsize" ${bytesText(args.zvolVolsize)} is smaller: the middleware refuses a zvol smaller than ` +
          'the image, and would do it after the zvol was made',
      );
    }
    const pool = args.zvol.slice(0, args.zvol.indexOf('/'));
    const space = await readPoolSpace(ctx, pool);
    return [
      {
        method: 'pool.dataset.create',
        params: zvolCreateParams(args),
        description:
          `Create a NEW zvol "${args.zvol}". Its parent "${parent}" exists and no dataset named "${args.zvol}" ` +
          'does, as read when this plan was made; a dataset of that name made since makes this call fail, and ' +
          'then nothing is converted. No `sparse` is sent, so whether the zvol is sparse is the system\'s ' +
          'default. ' +
          zvolSpaceSentence(pool, args.zvolVolsize, space, 'THIS CALL IS REFUSED, and nothing is made.') +
          ' THIS IS THE FIRST OF TWO CALLS AND NOTHING IS ROLLED BACK: if the conversion below fails, the zvol ' +
          'stays. NO TOOL IN THIS CATALOG DELETES A ZVOL.',
      },
      {
        method: 'vm.device.convert',
        params: convertParams(args),
        description:
          `Convert "${args.imagePath}" into the zvol above, written with \`qemu-img convert -O raw\`. ` +
          `${imageSizeSentence(args, stat)} The middleware decides the direction from the two paths — a ` +
          '`source` ending in a disk-image format is an import — and requires the zvol to exist already; both ' +
          "are read from its implementation (`convert_disk`, `plugins/vm/vm_device_convert.py`) and are not on " +
          `this API surface. ${vmWatchSentence(VM_DISK_IMAGE_IMPORT_WATCH_SECONDS)} A large image routinely ` +
          'takes longer, and `tasks_recent_runs` is where the job is followed after that.',
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const args = parseVmDiskImageImportArgs(rawArgs);
    const api = ctx.system.client.api;
    // The one call whose rejection fails the tool: nothing has been made yet.
    const created: unknown = await firstValueFrom(api.call('pool.dataset.create', zvolCreateParams(args)));
    const outcome = {
      requested: vmDiskImageImportRequested(args),
      zvol: args.zvol,
      zvol_created: true,
      zvol_id: textOrNull(recordOrNull(created)?.['id']),
      watched_seconds: VM_DISK_IMAGE_IMPORT_WATCH_SECONDS,
    };
    try {
      const job = await watchJob(api, api.callAndGetJobId('vm.device.convert', convertParams(args)), {
        watchMs: VM_DISK_IMAGE_IMPORT_WATCH_MS,
        successStates: VM_JOB_SUCCESS_STATES,
        extra: convertResult,
      });
      return { ...outcome, convert_error: null, ...job, complete: job.ended && job.succeeded === true };
    } catch (reason) {
      // The zvol exists, so a conversion that could not be started is data.
      return {
        ...outcome,
        convert_error: errorText(reason),
        job_id: null,
        ended: false,
        succeeded: null,
        job_state: null,
        error: null,
        finished_at: null,
        watch_error: null,
        convert_result: null,
        complete: false,
      };
    }
  },
};

/*
 * vm_update. Read from the middleware source (`plugins/vm/crud.py`,
 * `lifecycle.py`), unconfirmed on a live system: `do_update` only writes the
 * stored row, and `start_vm` builds the domain from it, so a vCPU, memory or
 * CPU mode change applies at the next start; `autostart` only at the next system boot.
 * `validate` refuses `min_memory` above `memory` and a pinned `cpuset` too
 * small for the new total; both are refused at plan time where read. The
 * result is read off the updated entity `vm.update` answers with.
 */

/** Built in a fixed key order, only from what was passed. */
interface VmUpdateArgs {
  id: number;
  vcpus?: number;
  cores?: number;
  threads?: number;
  memory?: number;
  cpu_mode?: VmCpuMode;
  /** Null clears the stored model. */
  cpu_model?: string | null;
  autostart?: boolean;
}

const VM_CPU_FIELDS = ['vcpus', 'cores', 'threads'] as const;

/** What the domain is built from, so a change waits for the next start. */
const VM_HARDWARE_FIELDS = [...VM_CPU_FIELDS, 'memory', 'cpu_mode', 'cpu_model'] as const;

const VM_UPDATE_FIELDS = [...VM_HARDWARE_FIELDS, 'autostart'] as const;

function optionalCountArg(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`"${key}" must be a whole number, 1 or more`);
  }
  return value;
}

const VM_UPDATE_ARGS: readonly string[] = ['vm', 'id', ...VM_UPDATE_FIELDS, ...RESERVED_ARGS];

/**
 * A host mode always sends `cpu_model` null, whatever is stored: TrueNAS
 * refuses the mode while a model is, and `execute` may not branch on it.
 */
function cpuFields(args: Record<string, unknown>): Pick<VmUpdateArgs, 'cpu_mode' | 'cpu_model'> {
  const model = args['cpu_model'] === undefined ? undefined : textArg(args, 'cpu_model', false);
  if (args['cpu_mode'] === undefined) return model === undefined ? {} : { cpu_model: model };
  const mode = args['cpu_mode'];
  if (typeof mode !== 'string' || !Object.hasOwn(VM_CPU_MODES, mode)) {
    throw new Error(`"cpu_mode" must be one of ${Object.keys(VM_CPU_MODES).join(', ')}`);
  }
  const cpuMode = mode as VmCpuMode;
  checkModelMode(cpuMode, model ?? null);
  if (cpuMode !== 'CUSTOM') return { cpu_mode: cpuMode, cpu_model: null };
  return model === undefined ? { cpu_mode: cpuMode } : { cpu_mode: cpuMode, cpu_model: model };
}

/** Any other key is refused by allowlist, so none is silently dropped. */
function parseVmUpdateArgs(args: Record<string, unknown>): VmUpdateArgs {
  refuseArgs(
    args,
    Object.keys(args).filter((key) => !VM_UPDATE_ARGS.includes(key)),
    'this tool changes only `vcpus`, `cores`, `threads`, `memory`, `cpu_mode`, `cpu_model` and `autostart`',
  );
  const parsed: VmUpdateArgs = { id: parseVmId(args) };
  for (const key of [...VM_CPU_FIELDS, 'memory'] as const) {
    const value = optionalCountArg(args, key);
    if (value !== undefined) parsed[key] = value;
  }
  Object.assign(parsed, cpuFields(args));
  const autostart = args['autostart'];
  if (autostart !== undefined) {
    if (typeof autostart !== 'boolean') throw new Error('"autostart" must be a boolean');
    parsed.autostart = autostart;
  }
  if (VM_UPDATE_FIELDS.every((key) => parsed[key] === undefined)) {
    throw new Error(`Name at least one of ${VM_UPDATE_FIELDS.map((key) => `"${key}"`).join(', ')} to change`);
  }
  return parsed;
}

function changesHardware(args: VmUpdateArgs): boolean {
  return VM_HARDWARE_FIELDS.some((key) => args[key] !== undefined);
}

function vmUpdateFields(args: VmUpdateArgs): CallParams<ApiSurface, 'vm.update'>[1] {
  return {
    ...(args.vcpus === undefined ? {} : { vcpus: args.vcpus }),
    ...(args.cores === undefined ? {} : { cores: args.cores }),
    ...(args.threads === undefined ? {} : { threads: args.threads }),
    ...(args.memory === undefined ? {} : { memory: args.memory }),
    ...(args.cpu_mode === undefined ? {} : { cpu_mode: args.cpu_mode }),
    ...(args.cpu_model === undefined ? {} : { cpu_model: args.cpu_model }),
    ...(args.autostart === undefined ? {} : { autostart: args.autostart }),
  };
}

interface VmConfig extends VmCpu {
  id: number | null;
  name: string | null;
  state: string | null;
  vcpus: number | null;
  cores: number | null;
  threads: number | null;
  total_vcpus: number | null;
  memory: number | null;
  min_memory: number | null;
  autostart: boolean | null;
}

/** `memory` is reported as stored, unconverted, since that is what this tool sends. */
function vmConfigOf(entry: Partial<VmEntry>): VmConfig {
  const status = (recordOrNull(entry.status) ?? {}) as Partial<VmEntry['status']>;
  return {
    id: numberOrNull(entry.id),
    name: textOrNull(entry.name),
    state: textOrNull(status.state),
    vcpus: numberOrNull(entry.vcpus),
    cores: numberOrNull(entry.cores),
    threads: numberOrNull(entry.threads),
    total_vcpus: totalVcpus(entry.vcpus, entry.cores, entry.threads),
    memory: numberOrNull(entry.memory),
    min_memory: numberOrNull(entry.min_memory),
    ...vmCpuOf(entry),
    autostart: booleanOrNull(entry.autostart),
  };
}

/** The id is checked on the response, not trusted to the filter. */
async function readVmRow(ctx: ToolContext, id: number): Promise<VmEntry | null> {
  const rows = await firstValueFrom(
    ctx.system.client.api.query('vm.query', [['id', '=', id]]),
  );
  return rows.find((candidate) => numberOrNull(candidate.id) === id) ?? null;
}

/**
 * Distinct host CPUs in a `cpuset` such as `0-3,6`, or null for another form
 * (which refuses nothing). Overlaps count once, as the middleware's
 * `parse_numeric_set` builds a set; ranges are merged, not expanded.
 */
function cpusetCount(cpuset: string): number | null {
  const ranges: [number, number][] = [];
  for (const part of cpuset.split(',')) {
    const range = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(part);
    if (range === null) return null;
    const low = Number(range[1]);
    const high = range[2] === undefined ? low : Number(range[2]);
    if (high < low) return null;
    ranges.push([low, high]);
  }
  ranges.sort((a, b) => a[0] - b[0]);
  let count = 0;
  let reached = -1;
  for (const [low, high] of ranges) {
    if (high > reached) {
      count += high - Math.max(low, reached + 1) + 1;
      reached = high;
    }
  }
  return count;
}

function newTotalVcpus(args: VmUpdateArgs, now: VmConfig): number | null {
  return totalVcpus(args.vcpus ?? now.vcpus, args.cores ?? now.cores, args.threads ?? now.threads);
}

/** The middleware `validate` refusals, made only where the compared values were read. */
function vmUpdateRefusal(args: VmUpdateArgs, now: VmConfig, row: VmEntry, label: string): string | null {
  if (args.memory !== undefined && now.min_memory !== null && now.min_memory > args.memory) {
    return (
      `${label} has a memory floor (\`min_memory\`) of ${now.min_memory}, above the \`memory\` ${args.memory} ` +
      'asked for, and the middleware refuses a floor above the memory. This tool does not change the floor.'
    );
  }
  const cpuset = textOrNull(row.cpuset);
  const total = newTotalVcpus(args, now);
  if (VM_CPU_FIELDS.some((key) => args[key] !== undefined) && booleanOrNull(row.pin_vcpus) === true) {
    const pinned = cpuset === null ? null : cpusetCount(cpuset);
    if (pinned !== null && total !== null && pinned !== total) {
      return (
        `${label} pins its vCPUs to host CPUs \`${cpuset}\`, which is ${plural(pinned, 'CPU')}, and the ` +
        `middleware refuses a pinned machine whose vCPU total is not that count; this would make it ${total}. ` +
        'This tool does not change the pinning.'
      );
    }
  }
  if (args.cpu_mode === undefined && args.cpu_model != null && now.cpu_mode !== null && now.cpu_mode !== 'CUSTOM') {
    return (
      `${label} has \`cpu_mode\` ${now.cpu_mode}, and the middleware refuses a \`cpu_model\` in any mode but ` +
      'CUSTOM; send `cpu_mode` CUSTOM with it.'
    );
  }
  return null;
}

function vmFieldChange<T extends number | boolean | string>(field: string, now: T | null, next: T): string {
  if (now === null) return ` \`${field}\`: not readable now; set to ${next}.`;
  if (now === next) return ` \`${field}\`: already ${next}, so unchanged.`;
  return ` \`${field}\`: ${now} → ${next}.`;
}

function vmTotalSentence(args: VmUpdateArgs, now: VmConfig): string {
  if (VM_CPU_FIELDS.every((key) => args[key] === undefined)) return '';
  const after = newTotalVcpus(args, now);
  const before =
    now.total_vcpus === null
      ? ' How many vCPUs the machine sees now could not be read'
      : ` The machine sees ${now.total_vcpus} vCPUs now`;
  if (after === null) {
    return `${before}, and what it will see could not be worked out, since a field not sent could not be read.`;
  }
  return now.total_vcpus === null
    ? `${before}; it will see ${after} (sockets × cores × threads, as \`vms_list\` reports \`vcpus\`).`
    : `${before} (sockets × cores × threads, as \`vms_list\` reports \`vcpus\`) and will see ${after}.`;
}

function vmMemoryChange(args: VmUpdateArgs, now: VmConfig): string {
  if (args.memory === undefined) return '';
  const floor =
    now.min_memory === null
      ? ''
      : ` Its memory floor (\`min_memory\`) of ${now.min_memory} is not changed.`;
  return (
    `${vmFieldChange('memory', now.memory, args.memory)} Sent as given — \`vms_list\` reads this field as MiB, ` +
    `which is TrueNAS's documented unit for it and is NOT on this API surface (unconfirmed).${floor}`
  );
}

/** The CPU fields sent, and what the guest gets from them with whatever is stored and not sent. */
function vmCpuChange(args: VmUpdateArgs, now: VmConfig, arch: string | null): string {
  if (args.cpu_mode === undefined && args.cpu_model === undefined) return '';
  const mode = args.cpu_mode === undefined ? '' : vmFieldChange<string>('cpu_mode', now.cpu_mode, args.cpu_mode);
  const stored = cpuModelWord(now);
  const sent = args.cpu_model === undefined ? null : args.cpu_model === null ? 'none' : `"${args.cpu_model}"`;
  const model = sent === null ? '' : vmFieldChange('cpu_model', stored, sent);
  const cleared =
    sent === 'none' && now.cpu_model !== null ? ` THE STORED MODEL "${now.cpu_model}" IS CLEARED.` : '';
  const nextMode = args.cpu_mode ?? now.cpu_mode;
  const guest =
    nextMode === null
      ? 'The `cpu_mode` it has could not be read, and the call is refused if it is not CUSTOM and a model is named.'
      : guestCpuSentence(nextMode, sent ?? stored);
  const foreign =
    arch !== null && args.cpu_mode !== undefined && args.cpu_mode !== 'CUSTOM'
      ? ` The machine is set to the \`${arch}\` architecture; newer TrueNAS versions refuse this mode where that ` +
        "does not match the system's own, which was not checked."
      : '';
  return `${mode}${model}${cleared} ${guest}${foreign}`;
}

function vmUpdateTimingSentence(args: VmUpdateArgs, now: VmConfig): string {
  if (!changesHardware(args)) return '';
  const rule =
    'THE NEW vCPU, MEMORY AND CPU MODE VALUES TAKE EFFECT THE NEXT TIME THE MACHINE STARTS: `vm.update` stores them and ' +
    'does not touch a running machine, which is built from what is stored each time it starts (read from the ' +
    'TrueNAS implementation, not checked against a live system).';
  if (now.state === null) {
    return ` ${rule} Its state could not be read when this plan was made, so whether it is running now is not established.`;
  }
  if (now.state === 'STOPPED') {
    return ` ${rule} It read as \`STOPPED\` when this plan was made, so nothing is running on the old values.`;
  }
  return (
    ` ${rule} It read as \`${now.state}\` when this plan was made, so IT KEEPS ITS CURRENT vCPUs, MEMORY AND CPU MODE ` +
    'UNTIL IT IS STARTED AGAIN — `vm_restart`, or `vm_stop` then `vm_start`, which this tool does not do.'
  );
}

function vmAutostartChange(args: VmUpdateArgs, now: VmConfig): string {
  if (args.autostart === undefined) return '';
  return (
    `${vmFieldChange('autostart', now.autostart, args.autostart)} This decides whether the machine is started ` +
    'when the system boots; it does not start or stop it now.'
  );
}

function vmUpdateConfirmed(sent: VmUpdateArgs, vm: VmConfig): boolean | null {
  const wanted: Record<string, string | number | boolean> = {};
  const got: Record<string, string | number | boolean | null> = {};
  // A null model is a value sent, so it is compared as a word.
  if (sent.cpu_model !== undefined) {
    wanted['cpu_model'] = sent.cpu_model === null ? 'none' : `"${sent.cpu_model}"`;
    got['cpu_model'] = cpuModelWord(vm);
  }
  for (const key of [...VM_CPU_FIELDS, 'memory', 'cpu_mode', 'autostart'] as const) {
    const value = sent[key];
    if (value !== undefined) [wanted[key], got[key]] = [value, vm[key]];
  }
  return agreement(wanted, got);
}

/** An unknown state word counts as running, not as stopped. */
function pendingUntilNextStart(args: VmUpdateArgs, previous: VmConfig | null): boolean | null {
  if (!changesHardware(args)) return false;
  if (previous?.state == null) return null;
  return previous.state !== 'STOPPED';
}

const VM_UPDATE_GUIDANCE =
  '`requested` is exactly what was sent besides the id. `previous` is the machine as read immediately before ' +
  'the call, and `vm` is the machine the update itself answered with — never copied from the request. Both ' +
  'carry the same fields: `id`; `name`; `state`, the middleware\'s own state word; `vcpus`, `cores` and ' +
  '`threads`, the virtual sockets, cores per socket and threads per core; `total_vcpus`, their product, which ' +
  'is what the machine sees and what `vms_list` reports as `vcpus`, null where any of the three could not be ' +
  "read; `memory`, as the system stores it and NOT converted — `vms_list` reads it as MiB, TrueNAS's " +
  'documented unit, which is (unconfirmed) on this API — and `min_memory`, the memory floor, null where none ' +
  'is set; `cpu_mode`; `cpu_model`, with `cpu_model_reported` true where a null one is a machine with no model ' +
  'set and false where it could not be read; and `autostart`. Each is null where the system stated no value this tool could read. `lookup` is ' +
  '`FOUND`, `NOT_FOUND` (the read listed no machine with that id) or `UNREADABLE` (the read failed, with ' +
  '`lookup_error` naming why); `previous` is null under the last two, and the update is sent in all three. ' +
  '`vm` is null where the answer was not a record, which is not evidence that nothing changed — `vms_list` ' +
  'shows what the system now holds. `confirmed` is whether `vm` holds every field that was sent: FALSE IS NOT ' +
  'A SUCCESS — the call did not reject and at least one was stored as something else — and null is a `vm` ' +
  'that is null or in which one could not be read. `pending_until_next_start` is true where a vCPU, memory ' +
  'or CPU mode or model field was sent and the machine was not `STOPPED` before the call: IT IS STILL RUNNING ' +
  'ON ITS OLD vCPUs, MEMORY AND CPU, and the new ones take effect when it next starts. It is false where none was sent or the machine ' +
  'read `STOPPED`, and null where its state was not read. `vm.state` is the state when the update answered and ' +
  'is not changed by it.';

export const vmUpdate: MutatingTool = {
  name: 'vm_update',
  description:
    "Changes one virtual machine's vCPU allocation, memory, CPU mode and model or autostart on a TrueNAS system. Two-phase: " +
    'called without a confirmation_token it returns a plan for user approval; called with one it sends the ' +
    'change. ONLY THE LIBVIRT-BACKED VMs CAN BE CHANGED HERE — the ones `vms_list` reports with `source` ' +
    "`vm`; `vm` is that entry's numeric `id`. At least one other field is required, and ONLY THE " +
    'FIELDS NAMED ARE SENT, save that a host `cpu_mode` also clears the stored `cpu_model`. `vcpus`, ' +
    '`cores` and `threads` are virtual sockets, cores per socket and threads per core, as `vm_create` takes ' +
    'them, and the machine sees their product — so `vcpus` alone is NOT the total `vms_list` reports, and the ' +
    'plan states the total before and after. `memory` CARRIES NO UNIT: `vms_list` reads it as MiB ' +
    "(unconfirmed). `cpu_mode` HOST-PASSTHROUGH gives the guest the system's exact CPU; for a machine that may " +
    'move to other hardware use CUSTOM with a `cpu_model`. The plan states ' +
    'each field now and after. THE MACHINE IS NOT STARTED, STOPPED OR RESTARTED: new vCPU, memory and CPU mode ' +
    'values take effect the next time it starts, so a running machine keeps its current ones until ' +
    '`vm_restart` or `vm_stop` and `vm_start`, and the plan says which case it is from the state it read. ' +
    '`autostart` decides whether the machine starts when the system boots, not now. THE PLAN FAILS, naming why, ' +
    'for an id no machine on the `vm` stack has, a `memory` below its memory floor (`min_memory`), a vCPU total ' +
    'its pinned host CPUs do not match, a `cpu_model` in a mode other than CUSTOM and one the system does not ' +
    'offer. Any other argument is refused, including the name, description, ' +
    'memory floor, CPU pinning, bootloader and secure boot. `destructiveness` is `reversible`: the same call with the earlier values puts them ' +
    'back.',
  resultGuidance: VM_UPDATE_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      vm: {
        type: 'integer',
        description:
          "The virtual machine's numeric `id` as `vms_list` reports it for an entry whose `source` is `vm`, on " +
          'the system being targeted.',
      },
      vcpus: { type: 'integer', minimum: 1, description: 'Optional; virtual sockets.' },
      cores: { type: 'integer', minimum: 1, description: 'Optional; cores per socket.' },
      threads: { type: 'integer', minimum: 1, description: 'Optional; threads per core.' },
      memory: {
        type: 'integer',
        minimum: 1,
        description: 'Optional; memory, sent as given. `vms_list` reads this field as MiB, which is (unconfirmed).',
      },
      cpu_mode: {
        type: 'string',
        enum: Object.keys(VM_CPU_MODES),
        description: "Optional; the guest's CPU: the system's own, one modelled on it, or CUSTOM.",
      },
      cpu_model: {
        // `oneOf`, not a type array: several provider APIs reject the latter.
        oneOf: [{ type: 'string', minLength: 1 }, { type: 'null' }],
        description:
          'Optional; a CPU model the system offers, only where the mode is CUSTOM; the plan fails for another, ' +
          'naming those it does. null clears it, which under CUSTOM leaves a basic generic CPU.',
      },
      autostart: {
        type: 'boolean',
        description: 'Optional; whether the machine is started when the system boots.',
      },
    },
    required: ['vm'],
  },
  requiredRole: Role.Full,
  mutating: true,
  destructiveness: 'reversible',
  // An id means a different VM on every system.
  singleSystem: true,
  normalizeArgs(rawArgs) {
    const { id, ...fields } = parseVmUpdateArgs(rawArgs);
    return { vm: id, ...fields };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const args = parseVmUpdateArgs(rawArgs);
    const row = await readVmRow(ctx, args.id);
    if (row === null) {
      throw new Error(
        `No virtual machine with id ${args.id} on the \`vm\` stack of this system — ${VM_IDS_FROM}`,
      );
    }
    const now = vmConfigOf(row);
    // describeVm reads the name alone; the rest of the reading is not this tool's.
    const label = describeVm(
      { listed: true, name: now.name, state: now.state, domain_state: null, shutdown_timeout: null },
      args.id,
    );
    const refusal = vmUpdateRefusal(args, now, row, label);
    if (refusal !== null) throw new Error(`${refusal} Nothing is changed.`);
    const arch = textOrNull(row.arch_type);
    if (args.cpu_model != null) await checkCpuModel(ctx, args.cpu_model, arch);
    return [
      {
        method: 'vm.query',
        params: vmReadParams(args.id),
        description:
          `Read the virtual machine with id ${args.id}, to report its vCPUs, memory, CPU mode and model, autostart and state as ` +
          'they were immediately before the change. Changes nothing, and the change is sent whatever it answers.',
      },
      {
        method: 'vm.update',
        params: [args.id, vmUpdateFields(args)],
        description:
          `Change ${label}. Only the fields below are sent, and nothing else about the machine changes; it is ` +
          'NOT started, stopped or restarted.' +
          (args.vcpus === undefined ? '' : vmFieldChange('vcpus', now.vcpus, args.vcpus)) +
          (args.cores === undefined ? '' : vmFieldChange('cores', now.cores, args.cores)) +
          (args.threads === undefined ? '' : vmFieldChange('threads', now.threads, args.threads)) +
          vmTotalSentence(args, now) +
          vmMemoryChange(args, now) +
          vmCpuChange(args, now, arch) +
          vmAutostartChange(args, now) +
          vmUpdateTimingSentence(args, now),
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const args = parseVmUpdateArgs(rawArgs);
    // Caught: it only reports, and nothing branches on it.
    let previous: VmConfig | null = null;
    let lookupError: string | null = null;
    let lookup: VmLookup = 'NOT_FOUND';
    try {
      const row = await readVmRow(ctx, args.id);
      if (row !== null) [previous, lookup] = [vmConfigOf(row), 'FOUND'];
    } catch (reason) {
      [lookupError, lookup] = [errorText(reason), 'UNREADABLE'];
    }
    const answer: unknown = await firstValueFrom(
      ctx.system.client.api.call('vm.update', [args.id, vmUpdateFields(args)]),
    );
    const answered = recordOrNull(answer);
    const vm = answered === null ? null : vmConfigOf(answered as Partial<VmEntry>);
    return {
      vm_id: args.id,
      requested: vmUpdateFields(args),
      lookup,
      lookup_error: lookupError,
      previous,
      vm,
      confirmed: vm === null ? null : vmUpdateConfirmed(args, vm),
      pending_until_next_start: pendingUntilNextStart(args, previous),
    };
  },
};
