import { firstValueFrom } from 'rxjs';
import { Role } from '@/interfaces';
import type { ConsoleCapture, VmConsoleAttacher } from '@/interfaces';
import type { MutatingTool, PlanStep, ReadOnlyTool, SystemHandle } from '@/catalog/tool';
import { SHELL_TOKEN_PARAMS } from '@/console/shell-token';
import { errorText } from '@/tools/common';
import { libvirtVmById, oneLibvirtVm, requestedVm, type VmRow } from '@/tools/vms';

/*
 * vm_console_read: a libvirt VM's serial console through `SystemHandle.consoles`,
 * attached fresh on every call and detached before it returns. It sends the
 * console nothing but the attach.
 */

const DEFAULT_WAIT_SECONDS = 3;
const MAX_WAIT_SECONDS = 20;
const DEFAULT_MAX_BYTES = 16 * 1024;
const MAX_MAX_BYTES = 64 * 1024;

/**
 * Strict, as `vm_logs` reads `lines`: a bound out of range is an error rather
 * than a clamp, since a quietly shorter wait reads as a quieter console.
 */
function boundedInteger(raw: unknown, name: string, fallback: number, max: number): number {
  if (raw == null) return fallback;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > max) {
    throw new Error(`"${name}" must be a whole number between 1 and ${max}`);
  }
  return raw;
}

const ESC = 0x1b;
const BEL = 0x07;

/** C0 controls, DEL and C1 controls; newline and tab are kept apart from these. */
function isControl(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

function inRange(text: string, at: number, low: number, high: number): boolean {
  const code = text.charCodeAt(at);
  return code >= low && code <= high;
}

/** Where the escape sequence starting at `at` ends: CSI, OSC, a charset designation, or two characters. */
function escapeEnd(text: string, at: number): number {
  const next = text[at + 1];
  if (next === '[') {
    let end = at + 2;
    while (inRange(text, end, 0x30, 0x3f)) end++;
    while (inRange(text, end, 0x20, 0x2f)) end++;
    return inRange(text, end, 0x40, 0x7e) ? end + 1 : end;
  }
  if (next === ']') {
    for (let end = at + 2; end < text.length; end++) {
      if (text.charCodeAt(end) === BEL) return end + 1;
      if (text.charCodeAt(end) === ESC && text[end + 1] === '\\') return end + 2;
    }
    return text.length;
  }
  if (next !== undefined && '()*+'.includes(next)) return Math.min(at + 3, text.length);
  return next === undefined ? at + 1 : at + 2;
}

/**
 * The console's bytes as text: UTF-8 decoded, `\r\n` read as a newline, and
 * every escape sequence and other control character removed and counted.
 * Newlines and tabs are kept.
 */
export function consoleText(bytes: Uint8Array): { text: string; removed: number } {
  const input = new TextDecoder().decode(bytes);
  let text = '';
  let removed = 0;
  let at = 0;
  while (at < input.length) {
    const code = input.charCodeAt(at);
    if (code === ESC) {
      at = escapeEnd(input, at);
      removed++;
    } else if (code === 0x0d && input[at + 1] === '\n') {
      at++;
    } else if (code === 0x0a || code === 0x09 || !isControl(code)) {
      text += input[at];
      at++;
    } else {
      removed++;
      at++;
    }
  }
  return { text, removed };
}

/**
 * That `vm.get_console` names a console device for the VM (unconfirmed: read
 * from the middleware source, where it is the serial console's pty). The
 * device itself is not reported.
 */
async function requireSerialConsole(system: SystemHandle, id: number, selector: string): Promise<void> {
  let answer: unknown;
  try {
    answer = await firstValueFrom(system.client.api.call('vm.get_console', [id]));
  } catch (reason) {
    throw new Error(
      `No serial console could be found for "${selector}", so nothing was attached ` +
        `(vm.get_console failed: ${errorText(reason)}).`,
      { cause: reason },
    );
  }
  if (typeof answer !== 'string' || answer.length === 0) {
    throw new Error(
      `"${selector}" has no serial console: vm.get_console named no console device for it, ` +
        'so nothing was attached.',
    );
  }
}

/** The seam, or an error saying this deployment has none. */
function consoleSeam(system: SystemHandle, verb: string, tool: string): VmConsoleAttacher {
  if (system.consoles === undefined) {
    throw new Error(
      `This deployment cannot attach to a VM console, so none can be ${verb}. \`${tool}\` attaches ` +
        'through the console seam the adapter supplies when it connects a system; without one there is ' +
        'no way to reach it.',
    );
  }
  return system.consoles;
}

/** The one libvirt VM `selector` names, refused where it is not running or has no serial console. */
async function consoleVm(system: SystemHandle, selector: string): Promise<{ id: number; row: VmRow }> {
  const found = await oneLibvirtVm(system, selector, {
    incus: 'this tool attaches only to the serial console of a libvirt-backed VM.',
    noId: 'its console can only be attached by id.',
  });
  return usableConsoleVm(system, found, selector);
}

/** `found`, refused where it is not running or has no serial console. */
async function usableConsoleVm(
  system: SystemHandle,
  found: { id: number; row: VmRow },
  selector: string,
): Promise<{ id: number; row: VmRow }> {
  const { state } = found.row;
  // Only a state read as something else refuses; an unread one is tried.
  if (state !== null && state !== 'RUNNING') {
    throw new Error(
      `"${selector}" is not running (its state reads as \`${state}\`), and a VM's serial console ` +
        'is only there while it runs. `vm_start` starts it.',
    );
  }
  await requireSerialConsole(system, found.id, selector);
  return found;
}

/** What one collect read, as both console tools report it. */
function captureFields(capture: ConsoleCapture): Record<string, unknown> {
  const { text, removed } = consoleText(capture.bytes);
  return {
    output: text,
    bytes_read: capture.bytes.length,
    truncated: capture.truncated,
    console_ended: capture.ended,
    control_sequences_removed: removed,
  };
}

const VM_CONSOLE_READ_GUIDANCE =
  '`output` is what the console sent while attached, as text: `\\r\\n` is read as a newline, and escape ' +
  'sequences (colour, cursor movement, screen clears) and other control characters are removed, ' +
  '`control_sequences_removed` counting them — a screen an installer redraws in place can read as ' +
  'repeated or jumbled lines for that reason. An empty `output` means the console sent nothing printable ' +
  'during the wait; it does not mean the VM is idle or hung. `bytes_read` is the bytes received before ' +
  'cleaning. `truncated` is true where `max_bytes` was reached and the read stopped there: output after it ' +
  'was not read and is not kept anywhere by this tool. `console_ended` is true where the console closed ' +
  'during the wait — the VM stopping, or the system ending the session; any `error:` line in `output` is ' +
  "the system's own account of why. A fresh attach may begin with a line the system's console client " +
  'prints itself, such as `Connected to domain` (unconfirmed). `wait_seconds` and `max_bytes` are the ' +
  'bounds applied; the wait ends early at the byte bound or when the console ends.';

export const vmConsoleRead: ReadOnlyTool = {
  name: 'vm_console_read',
  description:
    'What one virtual machine prints on its serial console. `vm` names a libvirt VM (`source` `vm` in ' +
    '`vms_list`) by name or numeric id; a legacy incus VM is an error. Each call ATTACHES FRESH, listens ' +
    'for up to `wait_seconds` (default 3, at most 20) or until `max_bytes` (default 16384, at most 65536) ' +
    'have arrived, then detaches. NOTHING PRINTED WHILE NO CALL IS ATTACHED IS KEPT BY THIS TOOL: output ' +
    'between two calls is lost unless the system replays it on the next attach, which is not established. ' +
    'So call it while the thing to watch happens, or again until the output shows what you need. It ' +
    'sends the console nothing but the attach itself — no key, not even Enter — so a prompt already on ' +
    'screen is not printed again; `vm_console_write` types into it. A VM not running is ' +
    'an error saying so, as is one for which the system names no serial console. It reads only the ' +
    'serial console: a VM made by `vm_create` has no display device, and a boot menu or installer that ' +
    'draws on a graphical display only shows nothing here until the guest writes to its serial port, ' +
    'which many installers do only when told to on the kernel command line. An attach must stay up for a ' +
    'few seconds; one that ends sooner (a session still releasing the console, or another holding it) is tried ' +
    'again a few times, then reported as an error quoting what the system printed. Whether attaching while ' +
    'another session (the web UI) holds the console displaces it or is refused is not established. Recorded ' +
    'log output is `vm_logs`.',
  resultGuidance: VM_CONSOLE_READ_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      vm: {
        // `oneOf`, not a type array: several provider APIs reject the latter.
        oneOf: [{ type: 'string' }, { type: 'integer' }],
        description: 'The virtual machine, by name or numeric id, as `vms_list` reports them for `source` `vm`.',
      },
      wait_seconds: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_WAIT_SECONDS,
        description: `How long to listen once attached. Omitted, ${DEFAULT_WAIT_SECONDS}.`,
      },
      max_bytes: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_MAX_BYTES,
        description: `The most console bytes to keep; reading stops there. Omitted, ${DEFAULT_MAX_BYTES}.`,
      },
    },
    required: ['vm'],
  },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }, args) {
    const waitSeconds = boundedInteger(args['wait_seconds'], 'wait_seconds', DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS);
    const maxBytes = boundedInteger(args['max_bytes'], 'max_bytes', DEFAULT_MAX_BYTES, MAX_MAX_BYTES);
    const selector = requestedVm(args['vm']);
    const consoles = consoleSeam(system, 'read', 'vm_console_read');
    const { id, row } = await consoleVm(system, selector);

    const session = await consoles.attach(id, maxBytes);
    try {
      const capture = await session.collect(waitSeconds * 1000);
      return {
        source: 'vm',
        id,
        name: row.name,
        wait_seconds: waitSeconds,
        max_bytes: maxBytes,
        ...captureFields(capture),
      };
    } finally {
      session.close();
    }
  },
};

/*
 * vm_console_write: text and named keys typed into a libvirt VM's serial
 * console, then what the console printed for a bounded time. It attaches,
 * sends one frame, listens and detaches, through the same seam as the read.
 */

const MAX_TEXT_CHARS = 1024;
const MAX_KEYS = 32;

/** Each named key and what it sends, as an xterm-style terminal sends it. */
export const CONSOLE_KEYS: Readonly<Record<string, string>> = {
  Enter: '\r',
  Tab: '\t',
  Backspace: '\u007f',
  Escape: '\u001b',
  Space: ' ',
  Up: '\u001b[A',
  Down: '\u001b[B',
  Right: '\u001b[C',
  Left: '\u001b[D',
  Home: '\u001b[H',
  End: '\u001b[F',
  Insert: '\u001b[2~',
  Delete: '\u001b[3~',
  PageUp: '\u001b[5~',
  PageDown: '\u001b[6~',
  F1: '\u001bOP',
  F2: '\u001bOQ',
  F3: '\u001bOR',
  F4: '\u001bOS',
  F5: '\u001b[15~',
  F6: '\u001b[17~',
  F7: '\u001b[18~',
  F8: '\u001b[19~',
  F9: '\u001b[20~',
  F10: '\u001b[21~',
  F11: '\u001b[23~',
  F12: '\u001b[24~',
  // Ctrl-A to Ctrl-Z. Ctrl-] is left out: it is the console client's detach key.
  ...Object.fromEntries(
    [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map((letter) => [
      `Ctrl-${letter}`,
      String.fromCharCode(letter.charCodeAt(0) - 0x40),
    ]),
  ),
};

interface VmConsoleWriteArgs {
  vm: number;
  text: string;
  keys: string[];
  waitSeconds: number;
  maxBytes: number;
}

/**
 * Format characters (zero-width, bidi overrides) and line separators, which
 * `JSON.stringify` leaves raw: the plan would show text other than what is sent.
 */
const INVISIBLE = /[\p{Cf}\p{Zl}\p{Zp}]/u;

/**
 * Control characters go through `keys`, so the plan names every one. A lone
 * surrogate is refused because UTF-8 encoding would send U+FFFD in its place,
 * not the bytes the plan states.
 */
function consoleTextArg(raw: unknown): string {
  if (raw == null) return '';
  if (typeof raw !== 'string') throw new Error('"text" must be a string');
  // Code points, as the schema's `maxLength` counts them.
  if ([...raw].length > MAX_TEXT_CHARS) throw new Error(`"text" may be at most ${MAX_TEXT_CHARS} characters`);
  for (const char of raw) {
    if (isControl(char.charCodeAt(0))) {
      throw new Error(
        '"text" may hold only printable characters; send Enter, Tab, Escape and the other control keys ' +
          'as named `keys`',
      );
    }
    if (INVISIBLE.test(char)) {
      throw new Error(
        `"text" holds U+${char.codePointAt(0)?.toString(16).toUpperCase().padStart(4, '0')}, an invisible ` +
          'formatting character, which the plan could not show as sent',
      );
    }
    if (isLoneSurrogate(char)) {
      throw new Error('"text" holds a lone surrogate, which is not a character and cannot be sent as UTF-8');
    }
  }
  return raw;
}

/** `for…of` yields a paired surrogate as one two-unit string, so a one-unit surrogate is unpaired. */
function isLoneSurrogate(char: string): boolean {
  const code = char.charCodeAt(0);
  return char.length === 1 && code >= 0xd800 && code <= 0xdfff;
}

function consoleKeysArg(raw: unknown): string[] {
  if (raw == null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_KEYS) {
    throw new Error(`"keys" must be a list of at most ${MAX_KEYS} named keys`);
  }
  return raw.map((key: unknown) => {
    if (typeof key !== 'string' || !Object.hasOwn(CONSOLE_KEYS, key)) {
      throw new Error(`"keys" holds ${JSON.stringify(key)}, which is not a key this tool can send`);
    }
    return key;
  });
}

/**
 * An id, never a name: the token binds the arguments, and a name approved for
 * one machine can name another by the time the input is sent.
 */
function consoleVmIdArg(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
    throw new Error('"vm" must be the numeric id of a virtual machine, as `vms_list` reports it');
  }
  return raw;
}

/** The VM whose id is `id`, never one only named like it, refused as `consoleVm` refuses. */
async function consoleVmById(system: SystemHandle, id: number): Promise<{ id: number; row: VmRow }> {
  return usableConsoleVm(system, await libvirtVmById(system, id), String(id));
}

function parseVmConsoleWriteArgs(args: Record<string, unknown>): VmConsoleWriteArgs {
  const text = consoleTextArg(args['text']);
  const keys = consoleKeysArg(args['keys']);
  if (text.length === 0 && keys.length === 0) {
    throw new Error('Nothing to send: give "text", "keys" or both');
  }
  return {
    vm: consoleVmIdArg(args['vm']),
    text,
    keys,
    waitSeconds: boundedInteger(args['wait_seconds'], 'wait_seconds', DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS),
    maxBytes: boundedInteger(args['max_bytes'], 'max_bytes', DEFAULT_MAX_BYTES, MAX_MAX_BYTES),
  };
}

/** The one frame sent: the text, then each key's bytes in order. */
export function consoleInput(text: string, keys: readonly string[]): string {
  return text + keys.map((key) => CONSOLE_KEYS[key]).join('');
}

/** Text then keys, in the person's terms: `type "root", then press Enter`. */
function inputPhrase(args: VmConsoleWriteArgs): string {
  const typed = args.text.length === 0 ? null : `type ${JSON.stringify(args.text)}`;
  const pressed = args.keys.length === 0 ? null : `press ${args.keys.join(', ')}`;
  return [typed, pressed].filter((part) => part !== null).join(', then ');
}

function namedVm(row: VmRow, id: number): string {
  return `${row.name === null ? 'the virtual machine the system reported no name for' : `"${row.name}"`} (id ${id})`;
}

function writeSteps(args: VmConsoleWriteArgs, id: number, row: VmRow): PlanStep[] {
  const input = consoleInput(args.text, args.keys);
  const vm = namedVm(row, id);
  const state =
    row.state === null
      ? 'Its state could not be read when this plan was made.'
      : `Its state read as \`${row.state}\` when this plan was made.`;
  const phrase = inputPhrase(args);
  const bytes = byteLength(input);
  return [
    {
      method: 'vm.query',
      params: [],
      description:
        `Read the virtual machines again to find id ${id}, and send nothing where no virtual machine has ` +
        `that id or its state reads as anything other than \`RUNNING\`. ${state} Changes nothing.`,
      summary: `Check that ${vm} is still running`,
      kind: 'check',
    },
    {
      method: 'vm.get_console',
      params: [id],
      description: `Check that the system names a serial console for ${vm}, and send nothing where it names none. Changes nothing.`,
      summary: `Check that ${vm} has a serial console`,
      kind: 'check',
    },
    {
      method: 'auth.generate_token',
      params: SHELL_TOKEN_PARAMS,
      description:
        'Get a single-use token to attach to the console with. It is used once, at once, and appears in ' +
        'no plan, result or audit event.',
      summary: 'Get a one-time token to attach to the console',
      kind: 'check',
    },
    {
      method: '/websocket/shell/',
      params: { vm_id: id, input },
      description:
        `Attach to the serial console of ${vm} and wait a few seconds for the attach to hold, attaching again ` +
        'a few times and sending nothing where it keeps ending; then ' +
        `${phrase} — sent as one frame of ${bytes} ` +
        `${bytes === 1 ? 'byte' : 'bytes'}, exactly ${JSON.stringify(input)} as UTF-8 — then listen for up to ${args.waitSeconds} ` +
        `seconds or ${args.maxBytes} bytes, and detach.`,
      summary: `On the console of ${vm}, ${phrase}`,
      caution:
        'The guest acts on this input as if a person typed it at its console, and it cannot be taken back: ' +
        'what it does, up to erasing disks in an installer, is whatever the guest does with it.',
      kind: 'change',
    },
  ];
}

function byteLength(input: string): number {
  return new TextEncoder().encode(input).length;
}

const VM_CONSOLE_WRITE_GUIDANCE =
  '`bytes_sent` is the bytes written to the console in one frame; that they were sent does not establish ' +
  'what the guest did with them. The output fields read as `vm_console_read` reports them, over what the ' +
  'console printed from the attach until the wait ended, so they can begin with output from before the ' +
  'input arrived and include its echo.';

export const vmConsoleWrite: MutatingTool = {
  name: 'vm_console_write',
  description:
    'Types into one virtual machine\'s serial console, then returns what it printed. `vm` is the numeric ' +
    'id of a libvirt VM (`source` `vm` in `vms_list`), never its name, so the input cannot reach another ' +
    'machine given that name after approval. Sends `text` (printable characters only) and ' +
    'then `keys`, a list of named keys (Enter, Tab, Escape, arrows, F1-F12, Ctrl-C and the other Ctrl ' +
    'letters), as one frame, listens like `vm_console_read` for up to `wait_seconds` (default 3, at most 20) ' +
    'or `max_bytes` (default 16384, at most 65536), and detaches. It sends only once the attach has held as ' +
    '`vm_console_read` describes; one that keeps ending is an error and sends nothing. THE EFFECT IS WHATEVER THE GUEST DOES WITH ' +
    'THE INPUT — in an installer that can erase disks, at a root shell anything — and it is registered ' +
    '`irreversible`: nothing takes a keystroke back. Planning fails where the VM is not running ' +
    'or the system names no serial console for it; both are checked again before sending. EVERYTHING SENT ' +
    'IS SHOWN IN THE PLAN AND RECORDED VERBATIM IN THE AUDIT TRAIL, and its echo comes back in the result: ' +
    'nothing is masked, so never type a password that must stay secret — have the person type it at the ' +
    'web UI\'s console, or set a temporary one they change. Escape followed by other keys in one call may ' +
    'reach the guest as one sequence; send it alone. Each call needs its own approval and attaches fresh; ' +
    'nothing printed between calls is kept.',
  resultGuidance: VM_CONSOLE_WRITE_GUIDANCE + ' ' + VM_CONSOLE_READ_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      vm: {
        type: 'integer',
        minimum: 1,
        description: 'The virtual machine\'s numeric id, as `vms_list` reports it for `source` `vm`. Not a name.',
      },
      text: {
        type: 'string',
        maxLength: MAX_TEXT_CHARS,
        description: 'Printable text to type first. No newline: press Enter through `keys`.',
      },
      keys: {
        type: 'array',
        maxItems: MAX_KEYS,
        items: { type: 'string', enum: Object.keys(CONSOLE_KEYS) },
        description: 'Named keys to press after the text, in order.',
      },
      wait_seconds: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_WAIT_SECONDS,
        description: `How long to listen after sending. Omitted, ${DEFAULT_WAIT_SECONDS}.`,
      },
      max_bytes: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_MAX_BYTES,
        description: `The most console bytes to keep; reading stops there. Omitted, ${DEFAULT_MAX_BYTES}.`,
      },
    },
    required: ['vm'],
  },
  requiredRole: Role.Full,
  mutating: true,
  // Admitted by identity in ADMITTED_IRREVERSIBLE: the caller composes the
  // keystrokes, and the guest may act on them past undoing.
  destructiveness: 'irreversible',
  // A VM id differs per system, and typing into two guests at once is never one intent.
  singleSystem: true,
  normalizeArgs(rawArgs) {
    const args = parseVmConsoleWriteArgs(rawArgs);
    return {
      vm: args.vm,
      text: args.text,
      keys: args.keys,
      wait_seconds: args.waitSeconds,
      max_bytes: args.maxBytes,
    };
  },
  async plan({ system }, rawArgs) {
    const args = parseVmConsoleWriteArgs(rawArgs);
    consoleSeam(system, 'written to', 'vm_console_write');
    const { id, row } = await consoleVmById(system, args.vm);
    return writeSteps(args, id, row);
  },
  async execute({ system }, rawArgs) {
    const args = parseVmConsoleWriteArgs(rawArgs);
    const consoles = consoleSeam(system, 'written to', 'vm_console_write');
    // Read again and refused on, never branched on: the token binds the arguments.
    const { id, row } = await consoleVmById(system, args.vm);
    const input = consoleInput(args.text, args.keys);
    const session = await consoles.attach(id, args.maxBytes);
    try {
      session.send(input);
      const capture = await session.collect(args.waitSeconds * 1000);
      return {
        source: 'vm',
        id,
        name: row.name,
        bytes_sent: byteLength(input),
        wait_seconds: args.waitSeconds,
        max_bytes: args.maxBytes,
        ...captureFields(capture),
      };
    } finally {
      session.close();
    }
  },
};
