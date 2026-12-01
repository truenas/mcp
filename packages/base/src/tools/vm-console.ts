import { firstValueFrom } from 'rxjs';
import { Role } from '@/interfaces';
import { ReadOnlyTool, SystemHandle } from '@/catalog/tool';
import { errorText } from '@/tools/common';
import { oneLibvirtVm, requestedVm } from '@/tools/vms';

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
    'screen is not printed again, and this catalog has no tool that types into it. A VM not running is ' +
    'an error saying so, as is one for which the system names no serial console. It reads only the ' +
    'serial console: a VM made by `vm_create` has no display device, and a boot menu or installer that ' +
    'draws on a graphical display only shows nothing here until the guest writes to its serial port, ' +
    'which many installers do only when told to on the kernel command line. Whether attaching while ' +
    'another session (the web UI) holds the console displaces it or is refused is not established; a ' +
    'refusal reads as the console ending. Recorded log output is `vm_logs`.',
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
    const consoles = system.consoles;
    if (consoles === undefined) {
      throw new Error(
        'This deployment cannot attach to a VM console, so none can be read. `vm_console_read` attaches ' +
          'through the console seam the adapter supplies when it connects a system; without one there is ' +
          'no way to reach it.',
      );
    }

    const { id, row } = await oneLibvirtVm(system, selector, {
      incus: 'this tool attaches only to the serial console of a libvirt-backed VM.',
      noId: 'its console can only be attached by id.',
    });
    // Only a state read as something else refuses; an unread one is tried.
    if (row.state !== null && row.state !== 'RUNNING') {
      throw new Error(
        `"${selector}" is not running (its state reads as \`${row.state}\`), and a VM's serial console ` +
          'is only there while it runs. `vm_start` starts it.',
      );
    }
    await requireSerialConsole(system, id, selector);

    const session = await consoles.attach(id, maxBytes);
    try {
      const capture = await session.collect(waitSeconds * 1000);
      const { text, removed } = consoleText(capture.bytes);
      return {
        source: 'vm',
        id,
        name: row.name,
        wait_seconds: waitSeconds,
        max_bytes: maxBytes,
        output: text,
        bytes_read: capture.bytes.length,
        truncated: capture.truncated,
        console_ended: capture.ended,
        control_sequences_removed: removed,
      };
    } finally {
      session.close();
    }
  },
};
