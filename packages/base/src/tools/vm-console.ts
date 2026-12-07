import { firstValueFrom } from 'rxjs';
import { Role } from '@/interfaces';
import type { ConsoleCapture, ConsoleSession, KeptConsoles, KeptOutput, VmConsoleAttacher } from '@/interfaces';
import type { MutatingTool, PlanStep, ReadOnlyTool, SystemHandle } from '@/catalog/tool';
import { SHELL_TOKEN_PARAMS } from '@/console/shell-token';
import { errorText } from '@/tools/common';
import { libvirtVmById, oneLibvirtVm, requestedVm, type VmRow } from '@/tools/vms';

/*
 * vm_console_read: a libvirt VM's serial console through `SystemHandle.consoles`,
 * attached fresh on every call and detached before it returns, or, with `keep`,
 * read from what the seam keeps attached in the background. It sends the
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
 * The marker standing for a complete SGR sequence (`ESC [ params m`, no
 * private prefix or intermediates) from `at` to `end`, or null for any other
 * sequence. Empty parameters are the reset, `0`, as ECMA-48 defaults them.
 */
function sgrMarker(text: string, at: number, end: number): string | null {
  if (text[at + 1] !== '[' || text[end - 1] !== 'm') return null;
  const params = text.slice(at + 2, end - 1);
  if (!/^[0-9;:]*$/.test(params)) return null;
  return `[[sgr ${params === '' ? '0' : params}]]`;
}

/**
 * The console's bytes as text: UTF-8 decoded, `\r\n` read as a newline, and
 * every escape sequence and other control character removed and counted.
 * Newlines and tabs are kept. With `attributes`, each SGR sequence (colour,
 * reverse video, bold) is kept as a `[[sgr …]]` marker instead, uncounted.
 */
export function consoleText(bytes: Uint8Array, attributes = false): { text: string; removed: number } {
  const input = new TextDecoder().decode(bytes);
  let text = '';
  let removed = 0;
  let at = 0;
  while (at < input.length) {
    const code = input.charCodeAt(at);
    if (code === ESC) {
      const end = escapeEnd(input, at);
      const marker = attributes ? sgrMarker(input, at, end) : null;
      if (marker === null) removed++;
      else text += marker;
      at = end;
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

/** How `oneLibvirtVm` words a VM the console tools cannot attach to. */
const CONSOLE_VM_WORDS = {
  incus: 'this tool attaches only to the serial console of a libvirt-backed VM.',
  noId: 'its console can only be attached by id.',
};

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
function captureFields(capture: ConsoleCapture, attributes: boolean): Record<string, unknown> {
  const { text, removed } = consoleText(capture.bytes, attributes);
  return {
    output: text,
    bytes_read: capture.bytes.length,
    truncated: capture.truncated,
    console_ended: capture.ended,
    control_sequences_removed: removed,
  };
}

/** The fields only a read of kept output fills, null on a fresh attach. */
function keptFields(kept: KeptOutput | null, keeping: boolean): Record<string, unknown> {
  return {
    from_kept_output: kept !== null,
    keeping,
    output_from: kept?.start ?? null,
    next_since: kept?.end ?? null,
    dropped_bytes: kept?.dropped ?? null,
    more_kept_bytes: kept?.remaining ?? null,
    possible_gaps: kept?.gaps ?? null,
  };
}

/** `keep` as given: true, false, or null where omitted. */
function keepArg(raw: unknown): boolean | null {
  if (raw == null) return null;
  if (typeof raw !== 'boolean') throw new Error('"keep" must be true or false');
  return raw;
}

function attributesArg(raw: unknown): boolean {
  if (raw == null) return false;
  if (typeof raw !== 'boolean') throw new Error('"attributes" must be true or false');
  return raw;
}

const ATTRIBUTES_SCHEMA = {
  type: 'boolean',
  description:
    'true: keep each display-attribute sequence (reverse video, colour, bold) in `output` as a ' +
    '`[[sgr …]]` marker, so a highlighted menu item can be told from the rest. Omitted, false.',
};

function sinceArg(raw: unknown): number | null {
  if (raw == null) return null;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
    throw new Error('"since" must be a whole number of at least 0, the `next_since` a previous read returned');
  }
  return raw;
}

interface ReadArgs {
  waitSeconds: number;
  maxBytes: number;
  keep: boolean | null;
  since: number | null;
  attributes: boolean;
}

/** Reads the kept output of VM `id`, starting to keep it first where `keep` asks; null where none is kept. */
async function readKept(
  system: SystemHandle,
  kept: KeptConsoles,
  found: { id: number; row: VmRow },
  selector: string,
  args: ReadArgs,
): Promise<KeptOutput | null> {
  const { id } = found;
  if (args.keep === true && kept.state(id) !== 'KEEPING') {
    await usableConsoleVm(system, found, selector);
    await kept.start(id);
  }
  if (kept.state(id) === null) {
    if (args.since !== null) {
      throw new Error(
        `No output is kept for "${selector}", so there is nothing to read from "since"; \`keep: true\` starts keeping it.`,
      );
    }
    return null;
  }
  const output = await kept.read(id, args.since, args.maxBytes, args.waitSeconds * 1000);
  if (args.keep === false) kept.stop(id);
  return output;
}

const ATTRIBUTE_MARKER_GUIDANCE =
  'With `attributes: true`, each display-attribute (SGR) sequence is kept in `output` where it arrived, ' +
  'as `[[sgr P]]` with P its parameters as sent, and is not counted as removed: `0` resets every ' +
  'attribute, `7` starts reverse video and `27` ends it, `1` is bold, `30`-`37` and `40`-`47` set the ' +
  'foreground and background colour. An attribute holds until a later marker resets or changes it. A ' +
  'menu highlights its selected item with markers that differ from the other items\', reverse video or ' +
  'a colour pair. Cursor movement is still removed, so `output` is in the order the console sent it, ' +
  'not where it landed on the screen, and where the cursor ends is not reported. A `[[` the guest ' +
  'printed itself is not escaped.';

const VM_CONSOLE_READ_GUIDANCE =
  '`output` is what the console sent while attached, as text: `\\r\\n` is read as a newline, and escape ' +
  'sequences (colour, cursor movement, screen clears) and other control characters are removed, ' +
  '`control_sequences_removed` counting them — a screen an installer redraws in place can read as ' +
  'repeated or jumbled lines for that reason. An empty `output` means the console sent nothing printable ' +
  'during the wait; it does not mean the VM is idle or hung. `bytes_read` is the bytes received before ' +
  'cleaning. `truncated` is true where `max_bytes` was reached and the read stopped there: on a fresh ' +
  'attach, output after it was not read, and is kept only where the console is being kept (`keep`). `console_ended` is true where the console closed ' +
  'during the wait — the VM stopping, or the system ending the session; any `error:` line in `output` is ' +
  "the system's own account of why. A fresh attach may begin with a line the system's console client " +
  'prints itself, such as `Connected to domain` (unconfirmed). `wait_seconds` and `max_bytes` are the ' +
  'bounds applied; the wait ends early at the byte bound or when the console ends. ' +
  ATTRIBUTE_MARKER_GUIDANCE;

const KEPT_OUTPUT_GUIDANCE =
  '`from_kept_output` is true where `output` came from what the server keeps attached in the background ' +
  '(`keep`) rather than a fresh attach; every field after it is null otherwise, except `keeping`, which ' +
  'says whether the console is still kept after this call. Kept output is addressed by byte position ' +
  'since keeping began: `output_from` is where `output` starts and `next_since` is the `since` to pass ' +
  'next. Without `since`, a read starts where the latest attach began: where keeping started, or where ' +
  '`keep: true` attached again after the console ended, so output from before the VM stopped is not ' +
  'returned; `since: 0` reads from the oldest kept. A read of kept output answers at once where any is kept past `since`, and listens for ' +
  '`wait_seconds` only where none is. `dropped_bytes` counts output between `since` (or that start) and `output_from` ' +
  'that was dropped as the kept buffer filled: where it is above 0, the start of what was asked for is ' +
  'lost and `output` is not the whole history. `more_kept_bytes` is output already kept past ' +
  '`next_since` that `max_bytes` left out, and `truncated` is true where it is above 0; read on from ' +
  '`next_since`. `possible_gaps` counts points within `output` where output may be missing, because the ' +
  'keeping stepped aside for `vm_console_write` or re-attached, or one collect reached its bound. ' +
  '`console_ended` on kept output means the console ended and nothing is attached any longer; the ' +
  'output stays readable until `keep: false`, and `keep: true` attaches again where the VM runs. ' +
  'Positions split bytes where they fall, so a character or escape sequence can be cut at either end.';

export const vmConsoleRead: ReadOnlyTool = {
  name: 'vm_console_read',
  description:
    'What one virtual machine prints on its serial console. `vm` names a libvirt VM (`source` `vm` in ' +
    '`vms_list`) by name or numeric id; a legacy incus VM is an error. By default each call ATTACHES FRESH, ' +
    'listens for up to `wait_seconds` (default 3, at most 20) or until `max_bytes` (default 16384, at most ' +
    '65536) have arrived, then detaches, and output printed between calls is lost. `keep: true` instead ' +
    'leaves the console attached in the background, keeping its last 65536 bytes until the console ends, ' +
    'a call with `keep: false`, or the server exits; each read then returns kept output from `since` (the ' +
    '`next_since` a previous read returned; omitted, from the latest attach), so a long step can be waited through ' +
    'and a screen already drawn read again. Whether a kept attach blocks or displaces the web UI\'s console ' +
    'or another attach is not established: release it with `keep: false` when a person needs the console. ' +
    'It sends nothing but the attach — no key, not even Enter — so a prompt already on screen shows only ' +
    'where it was kept; `vm_console_write` types into it. A VM not running is an error, unless output is ' +
    'kept for it, as is one for which the system names no serial console. Only the serial console is read: ' +
    'a VM made by `vm_create` has no display device, and an installer drawing on a graphical display shows ' +
    'nothing here until the guest writes to its serial port. An attach must stay up a few seconds; one that ' +
    'ends sooner is tried again a few times, then reported as an error quoting what the system printed. ' +
    'Display attributes are removed from `output` unless `attributes: true` keeps them as markers, which ' +
    'is how a menu\'s highlighted item shows. Recorded log output is `vm_logs`.',
  resultGuidance: VM_CONSOLE_READ_GUIDANCE + ' ' + KEPT_OUTPUT_GUIDANCE,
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
      keep: {
        type: 'boolean',
        description:
          'true: keep the console attached in the background after this call, and read what is kept. ' +
          'false: stop keeping it after this read. Omitted: leave it as it is.',
      },
      since: {
        type: 'integer',
        minimum: 0,
        description:
          'Where to read kept output from: the `next_since` a previous read returned. Omitted, where the latest attach began.',
      },
      attributes: ATTRIBUTES_SCHEMA,
    },
    required: ['vm'],
  },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }, rawArgs) {
    const args: ReadArgs = {
      waitSeconds: boundedInteger(rawArgs['wait_seconds'], 'wait_seconds', DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS),
      maxBytes: boundedInteger(rawArgs['max_bytes'], 'max_bytes', DEFAULT_MAX_BYTES, MAX_MAX_BYTES),
      keep: keepArg(rawArgs['keep']),
      since: sinceArg(rawArgs['since']),
      attributes: attributesArg(rawArgs['attributes']),
    };
    const selector = requestedVm(rawArgs['vm']);
    const consoles = consoleSeam(system, 'read', 'vm_console_read');
    const kept = consoles.kept;
    if (kept === undefined && (args.keep === true || args.since !== null)) {
      throw new Error('This deployment cannot keep a VM console attached, so `keep` and `since` cannot be used.');
    }
    const found = await oneLibvirtVm(system, selector, CONSOLE_VM_WORDS);
    const header = {
      source: 'vm',
      id: found.id,
      name: found.row.name,
      wait_seconds: args.waitSeconds,
      max_bytes: args.maxBytes,
    };
    const output = kept === undefined ? null : await readKept(system, kept, found, selector, args);
    if (output !== null) {
      const capture = { bytes: output.bytes, truncated: output.remaining > 0, ended: output.ended };
      const keeping = kept?.state(found.id) === 'KEEPING';
      return { ...header, ...captureFields(capture, args.attributes), ...keptFields(output, keeping) };
    }

    await usableConsoleVm(system, found, selector);
    const session = await consoles.attach(found.id, args.maxBytes);
    try {
      const capture = await session.collect(args.waitSeconds * 1000);
      return { ...header, ...captureFields(capture, args.attributes), ...keptFields(null, false) };
    } finally {
      session.close();
    }
  },
};

/*
 * vm_console_write: text and named keys typed into a libvirt VM's serial
 * console, then what the console printed for a bounded time. It attaches,
 * sends one frame (or, paced, one per key), listens and detaches, through the
 * same seam as the read.
 */

const MAX_TEXT_CHARS = 1024;
const MAX_KEYS = 32;
// 32 keys at this pause, the longest wait and the attach retries stay under the call ceiling.
const MAX_KEY_DELAY_MS = 500;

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
  keyDelayMs: number | null;
  waitSeconds: number;
  maxBytes: number;
  attributes: boolean;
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
    keyDelayMs: args['key_delay_ms'] == null ? null : boundedInteger(args['key_delay_ms'], 'key_delay_ms', 0, MAX_KEY_DELAY_MS),
    waitSeconds: boundedInteger(args['wait_seconds'], 'wait_seconds', DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS),
    maxBytes: boundedInteger(args['max_bytes'], 'max_bytes', DEFAULT_MAX_BYTES, MAX_MAX_BYTES),
    attributes: attributesArg(args['attributes']),
  };
}

/** Everything sent: the text, then each key's bytes in order. */
export function consoleInput(text: string, keys: readonly string[]): string {
  return text + keys.map((key) => CONSOLE_KEYS[key]).join('');
}

/**
 * The frames sent: the whole input as one, or, where keys are paced, the text
 * as one and then each key as its own, so an Escape never joins the next key.
 */
export function consoleFrames(text: string, keys: readonly string[], paced: boolean): string[] {
  if (!paced) return [consoleInput(text, keys)];
  return [...(text.length === 0 ? [] : [text]), ...keys.map((key) => CONSOLE_KEYS[key])];
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
  const paced = args.keyDelayMs !== null;
  const frames = consoleFrames(args.text, args.keys, paced);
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
      params: { vm_id: id, input, ...(paced ? { frames, key_delay_ms: args.keyDelayMs } : {}) },
      description:
        `Attach to the serial console of ${vm} and wait a few seconds for the attach to hold, attaching again ` +
        'a few times and sending nothing where it keeps ending; then ' +
        `${phrase} — ${framesSentence(frames, args.keyDelayMs)} — then listen for up to ${args.waitSeconds} ` +
        `seconds or ${args.maxBytes} bytes, and detach. Where \`vm_console_read\` keeps this console, ` +
        'the keeping detaches first and keeps the attach afterwards, sending nothing through it.',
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

function bytesText(count: number): string {
  return `${count} ${count === 1 ? 'byte' : 'bytes'}`;
}

/** How the input goes out, every byte quoted: one frame, or frames a pause apart. */
function framesSentence(frames: readonly string[], keyDelayMs: number | null): string {
  const total = bytesText(byteLength(frames.join('')));
  if (keyDelayMs === null || frames.length === 1) {
    return `sent as one frame of ${total}, exactly ${JSON.stringify(frames[0])} as UTF-8`;
  }
  return (
    `sent as ${frames.length} frames ${keyDelayMs} ms apart, ${total} in all, exactly ` +
    `${frames.map((frame) => JSON.stringify(frame)).join(', ')} as UTF-8`
  );
}

const VM_CONSOLE_WRITE_GUIDANCE =
  '`bytes_sent` and `frames_sent` are what was written to the console; that they were sent does not ' +
  'establish what the guest did with them. `complete` is false where the console ended part-way through ' +
  'paced keys: the frames before it were sent, the rest were not, and `send_error` says why; it is null ' +
  'otherwise. The output fields read as `vm_console_read` reports them, over what the ' +
  'console printed from the attach until the wait ended, so they can begin with output from before the ' +
  'input arrived and include its echo, and with `key_delay_ms` they include what it printed between keys.';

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
    'web UI\'s console, or set a temporary one they change. Keys go in the same frame as the text unless ' +
    '`key_delay_ms` sends each as its own frame that long after the last: a menu that drops keys sent at ' +
    'once, or reads Escape and the next key as one sequence, takes a whole path in one call that way. ' +
    '`attributes` shows a highlighted item as `vm_console_read` does. Each call needs its own approval and attaches fresh; ' +
    'where `vm_console_read` keeps the console, the keeping steps aside for the call and resumes on its ' +
    'attach, keeping what it printed.',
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
      key_delay_ms: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_KEY_DELAY_MS,
        description:
          'Milliseconds to pause before each key, each key then sent as its own frame after the text. ' +
          'Omitted, the text and keys go as one frame.',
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
      attributes: ATTRIBUTES_SCHEMA,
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
      key_delay_ms: args.keyDelayMs,
      wait_seconds: args.waitSeconds,
      max_bytes: args.maxBytes,
      attributes: args.attributes,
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
    const session = await consoles.attach(id, args.maxBytes);
    try {
      const sent = await sendFrames(session, consoleFrames(args.text, args.keys, args.keyDelayMs !== null), args.keyDelayMs);
      const capture = await session.collect(args.waitSeconds * 1000);
      return {
        source: 'vm',
        id,
        name: row.name,
        ...sent,
        wait_seconds: args.waitSeconds,
        max_bytes: args.maxBytes,
        ...captureFields(capture, args.attributes),
      };
    } finally {
      session.close();
    }
  },
};

/**
 * Sends each frame, pausing before every one after the first. Only the first
 * send's failure throws; after it, the input has reached the guest, so a
 * failure stops the sending and is reported.
 */
async function sendFrames(
  session: ConsoleSession,
  frames: readonly string[],
  keyDelayMs: number | null,
): Promise<{ bytes_sent: number; frames_sent: number; complete: boolean; send_error: string | null }> {
  let bytesSent = 0;
  let framesSent = 0;
  for (const frame of frames) {
    if (framesSent > 0 && keyDelayMs !== null) await pause(keyDelayMs);
    try {
      session.send(frame);
    } catch (reason) {
      if (framesSent === 0) throw reason;
      return { bytes_sent: bytesSent, frames_sent: framesSent, complete: false, send_error: errorText(reason) };
    }
    bytesSent += byteLength(frame);
    framesSent++;
  }
  return { bytes_sent: bytesSent, frames_sent: framesSent, complete: true, send_error: null };
}
