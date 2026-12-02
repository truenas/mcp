import { describe, expect, it, vi } from 'vitest';
import { SerialConsoleError } from '@/console/serial-console';
import type { ConsoleCapture, ConsoleSession } from '@/interfaces';
import { fakeSystem, failingSystem } from '@/testing/fake-systems';
import { vmConsoleRead } from '@/tools/index';
import { consoleText } from '@/tools/vm-console';

const ESC = '\u001b';

/** A libvirt VM as `vm.query` reports one; only id, name and state are read here. */
const vm = (over: Record<string, unknown> = {}) => ({
  id: 1,
  name: 'installer',
  vcpus: 1,
  cores: 1,
  threads: 1,
  memory: 2048,
  status: { state: 'RUNNING', domain_state: 'RUNNING' },
  ...over,
});

const capture = (over: Partial<ConsoleCapture> = {}): ConsoleCapture => ({
  bytes: new TextEncoder().encode('login: '),
  truncated: false,
  ended: false,
  ...over,
});

/** A system with a console seam whose one session answers `answer`. */
function wired(
  responses: Partial<Record<string, unknown>> = { ['vm.query']: [vm()], ['vm.get_console']: '/dev/pts/3' },
  answer: ConsoleCapture = capture(),
) {
  const { ctx, call, query } = fakeSystem(responses);
  const session: ConsoleSession = { collect: vi.fn(() => Promise.resolve(answer)), send: vi.fn(), close: vi.fn() };
  const attach = vi.fn(() => Promise.resolve(session));
  ctx.system.consoles = { attach };
  return { ctx, call, query, attach, session };
}

describe('vm_console_read', () => {
  it('attaches to the VM it was asked for and reports what the console sent', async () => {
    const { ctx, attach, session } = wired();
    expect(await vmConsoleRead.handler(ctx, { vm: 'installer' })).toEqual({
      source: 'vm',
      id: 1,
      name: 'installer',
      wait_seconds: 3,
      max_bytes: 16384,
      output: 'login: ',
      bytes_read: 7,
      truncated: false,
      console_ended: false,
      control_sequences_removed: 0,
    });
    expect(attach).toHaveBeenCalledWith(1, 16384);
    expect(session.collect).toHaveBeenCalledWith(3000);
    expect(session.send).not.toHaveBeenCalled();
    expect(session.close).toHaveBeenCalled();
  });

  it('applies the wait and byte bounds it was given', async () => {
    const { ctx, attach, session } = wired();
    expect(await vmConsoleRead.handler(ctx, { vm: 1, wait_seconds: 20, max_bytes: 65536 })).toMatchObject({
      wait_seconds: 20,
      max_bytes: 65536,
    });
    expect(attach).toHaveBeenCalledWith(1, 65536);
    expect(session.collect).toHaveBeenCalledWith(20_000);
  });

  it('refuses a bound it cannot honour rather than applying another', async () => {
    const { ctx, attach } = wired();
    for (const wait_seconds of [0, 21, 1.5, '3', true]) {
      await expect(vmConsoleRead.handler(ctx, { vm: 1, wait_seconds })).rejects.toThrow(
        /"wait_seconds" must be a whole number between 1 and 20/,
      );
    }
    for (const max_bytes of [0, 65537, 2.5]) {
      await expect(vmConsoleRead.handler(ctx, { vm: 1, max_bytes })).rejects.toThrow(
        /"max_bytes" must be a whole number between 1 and 65536/,
      );
    }
    expect(attach).not.toHaveBeenCalled();
  });

  it('carries truncation and the console ending through', async () => {
    const { ctx } = wired(undefined, capture({ truncated: true, ended: true }));
    expect(await vmConsoleRead.handler(ctx, { vm: 1 })).toMatchObject({ truncated: true, console_ended: true });
  });

  it('removes escape sequences and control characters, and counts them', async () => {
    const raw = `${ESC}[2J${ESC}[1;1HWelcome\r\nboot: ${ESC}[0m\u0007`;
    const { ctx } = wired(undefined, capture({ bytes: new TextEncoder().encode(raw) }));
    expect(await vmConsoleRead.handler(ctx, { vm: 1 })).toMatchObject({
      output: 'Welcome\nboot: ',
      bytes_read: raw.length,
      control_sequences_removed: 4,
    });
  });

  it('says a stopped VM has no console to read, before attaching', async () => {
    const { ctx, attach, call } = wired({ ['vm.query']: [vm({ status: { state: 'STOPPED' } })] });
    await expect(vmConsoleRead.handler(ctx, { vm: 'installer' })).rejects.toThrow(
      /"installer" is not running \(its state reads as `STOPPED`\)/,
    );
    expect(call).not.toHaveBeenCalledWith('vm.get_console', [1]);
    expect(attach).not.toHaveBeenCalled();
  });

  it('tries a VM whose state could not be read', async () => {
    const { ctx, attach } = wired({ ['vm.query']: [vm({ status: null })], ['vm.get_console']: '/dev/pts/3' });
    await vmConsoleRead.handler(ctx, { vm: 1 });
    expect(attach).toHaveBeenCalled();
  });

  it('says a VM has no serial console where the system names none', async () => {
    for (const device of [null, '']) {
      const { ctx, attach } = wired({ ['vm.query']: [vm()], ['vm.get_console']: device });
      await expect(vmConsoleRead.handler(ctx, { vm: 'installer' })).rejects.toThrow(
        /"installer" has no serial console/,
      );
      expect(attach).not.toHaveBeenCalled();
    }
  });

  it('says no serial console could be found where the system could not name one', async () => {
    const { ctx } = failingSystem({ ['vm.query']: [vm()] }, { ['vm.get_console']: new Error('Unable to find console') });
    ctx.system.consoles = { attach: vi.fn() };
    await expect(vmConsoleRead.handler(ctx, { vm: 1 })).rejects.toThrow(
      /No serial console could be found for "1", so nothing was attached \(vm.get_console failed: Unable to find console\)/,
    );
  });

  it('reports the seam\'s refusal to attach, which never quotes the token', async () => {
    const { ctx } = wired();
    const refusal = new SerialConsoleError('REFUSED', 1, 'The system refused to attach to the console of VM 1: denied');
    ctx.system.consoles = { attach: () => Promise.reject(refusal) };
    await expect(vmConsoleRead.handler(ctx, { vm: 1 })).rejects.toThrow(refusal.message);
  });

  it('detaches even when the wait fails', async () => {
    const { ctx, session } = wired();
    session.collect = vi.fn(() => Promise.reject(new Error('broken')));
    await expect(vmConsoleRead.handler(ctx, { vm: 1 })).rejects.toThrow('broken');
    expect(session.close).toHaveBeenCalled();
  });

  it('refuses a legacy incus VM by name', async () => {
    const { ctx } = wired({
      ['vm.query']: [],
      ['virt.instance.query']: [{ id: 'web', name: 'web', type: 'VM', status: 'RUNNING' }],
    });
    await expect(vmConsoleRead.handler(ctx, { vm: 'web' })).rejects.toThrow(
      /"web" is a legacy incus-backed VM, and this tool attaches only to the serial console of a libvirt-backed VM/,
    );
  });

  it('refuses a VM whose id the system did not report', async () => {
    const { ctx } = wired({ ['vm.query']: [vm({ id: null })] });
    await expect(vmConsoleRead.handler(ctx, { vm: 'installer' })).rejects.toThrow(
      /reported no id for the virtual machine matching "installer", and its console can only be attached by id/,
    );
  });

  it('reports a deployment with no console seam before asking the system anything', async () => {
    const { ctx, query } = fakeSystem({ ['vm.query']: [vm()] });
    await expect(vmConsoleRead.handler(ctx, { vm: 1 })).rejects.toThrow(/cannot attach to a VM console/);
    expect(query).not.toHaveBeenCalled();
  });

  it('carries no field the tool does not name', async () => {
    const { ctx } = wired({ ['vm.query']: [vm({ vnc_password: 'SECRET' })], ['vm.get_console']: '/dev/pts/3' });
    const answer = (await vmConsoleRead.handler(ctx, { vm: 1 })) as Record<string, unknown>;
    expect(Object.keys(answer)).toEqual([
      'source',
      'id',
      'name',
      'wait_seconds',
      'max_bytes',
      'output',
      'bytes_read',
      'truncated',
      'console_ended',
      'control_sequences_removed',
    ]);
    expect(JSON.stringify(answer)).not.toContain('SECRET');
    expect(JSON.stringify(answer)).not.toContain('/dev/pts');
  });

  it('advertises the bounds its description states', () => {
    expect(vmConsoleRead.inputSchema).toMatchObject({
      required: ['vm'],
      properties: { wait_seconds: { minimum: 1, maximum: 20 }, max_bytes: { minimum: 1, maximum: 65536 } },
    });
    expect(vmConsoleRead.description).toContain('`wait_seconds` (default 3, at most 20)');
    expect(vmConsoleRead.description).toContain('`max_bytes` (default 16384, at most 65536)');
  });
});

describe('consoleText', () => {
  const clean = (raw: string) => consoleText(new TextEncoder().encode(raw));

  it('keeps printable text, newlines and tabs as they are', () => {
    expect(clean('a\tb\nc')).toEqual({ text: 'a\tb\nc', removed: 0 });
  });

  it('reads a carriage return before a newline as part of it, and drops a lone one', () => {
    expect(clean('a\r\nb\rc')).toEqual({ text: 'a\nbc', removed: 1 });
  });

  it('removes CSI sequences with parameters and intermediates', () => {
    expect(clean(`${ESC}[?25l${ESC}[38;5;196mred${ESC}[ q`)).toEqual({ text: 'red', removed: 3 });
  });

  it('removes OSC sequences ended by BEL or by ST, and one cut off at the end', () => {
    expect(clean(`${ESC}]0;title\u0007a${ESC}]2;x${ESC}\\b${ESC}]0;cut`)).toEqual({ text: 'ab', removed: 3 });
  });

  it('removes charset designations, two-character escapes and a trailing ESC', () => {
    expect(clean(`${ESC}(Ba${ESC}7b${ESC}`)).toEqual({ text: 'ab', removed: 3 });
  });

  it('removes a CSI cut off by the byte bound', () => {
    expect(clean(`ok${ESC}[1;3`)).toEqual({ text: 'ok', removed: 1 });
  });

  it('removes DEL and C1 controls', () => {
    expect(clean('a\u007fb\u009bc')).toEqual({ text: 'abc', removed: 2 });
  });

  it('decodes UTF-8 across the whole capture', () => {
    expect(clean('Grüße ✓')).toEqual({ text: 'Grüße ✓', removed: 0 });
  });
});
