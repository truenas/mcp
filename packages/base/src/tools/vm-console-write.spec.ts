import { describe, expect, it, vi } from 'vitest';
import { SerialConsoleError } from '@/console/serial-console';
import { Role, type ConsoleCapture, type ConsoleSession } from '@/interfaces';
import { fakeSystem, failingSystem } from '@/testing/fake-systems';
import { vmConsoleWrite } from '@/tools/index';
import { CONSOLE_KEYS, consoleInput } from '@/tools/vm-console';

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

const RUNNING = { ['vm.query']: [vm()], ['vm.get_console']: '/dev/pts/3' };

/** A system with a console seam whose one session answers `answer`. */
function wired(
  responses: Partial<Record<string, unknown>> = RUNNING,
  answer: ConsoleCapture = { bytes: new TextEncoder().encode('root\r\nPassword: '), truncated: false, ended: false },
) {
  const { ctx, call, query } = fakeSystem(responses);
  const session: ConsoleSession = { collect: vi.fn(() => Promise.resolve(answer)), send: vi.fn(), close: vi.fn() };
  const attach = vi.fn(() => Promise.resolve(session));
  ctx.system.consoles = { attach };
  return { ctx, call, query, attach, session };
}

describe('vm_console_write', () => {
  describe('arguments', () => {
    it('normalizes to every argument, defaults applied', () => {
      expect(vmConsoleWrite.normalizeArgs?.({ vm: 1, keys: ['Enter'], systems: 'nas' })).toEqual({
        vm: 1,
        text: '',
        keys: ['Enter'],
        key_delay_ms: null,
        wait_seconds: 3,
        max_bytes: 16384,
        attributes: false,
      });
    });

    // A name approved for one machine can name another by the time of the send.
    it('takes the VM by numeric id only, never by name', () => {
      for (const vm of ['installer', '1', 0, -1, 1.5, null]) {
        expect(() => vmConsoleWrite.normalizeArgs?.({ vm, keys: ['Enter'] })).toThrow(
          '"vm" must be the numeric id of a virtual machine, as `vms_list` reports it',
        );
      }
    });

    it('refuses a call that sends nothing', () => {
      for (const args of [{ vm: 1 }, { vm: 1, text: '', keys: [] }]) {
        expect(() => vmConsoleWrite.normalizeArgs?.(args)).toThrow('Nothing to send');
      }
    });

    it('refuses control characters in the text, so every one is a named key', () => {
      for (const text of ['root\n', 'a\tb', `${ESC}[A`, 'a\u007f', 'a\u001d']) {
        expect(() => vmConsoleWrite.normalizeArgs?.({ vm: 1, text })).toThrow(/may hold only printable characters/);
      }
    });

    // JSON.stringify leaves these raw, so the plan would read as other text.
    it('refuses invisible formatting characters in the text, naming the one it found', () => {
      expect(() => vmConsoleWrite.normalizeArgs?.({ vm: 1, text: 'rm ‮txt.exe' })).toThrow(
        '"text" holds U+202E, an invisible formatting character, which the plan could not show as sent',
      );
      for (const text of ['a​b', '⁦x', 'a﻿', 'a b', 'a b', '\u{E0041}']) {
        expect(() => vmConsoleWrite.normalizeArgs?.({ vm: 1, text })).toThrow(/invisible formatting character/);
      }
      expect(vmConsoleWrite.normalizeArgs?.({ vm: 1, text: 'café ü' })).toMatchObject({ text: 'café ü' });
    });

    // UTF-8 encoding would send U+FFFD's bytes, not the ones the plan states.
    it('refuses a lone surrogate in the text, and keeps a paired one', () => {
      for (const text of ['a\ud800', '\udc00b', 'x\udbff\udbffy']) {
        expect(() => vmConsoleWrite.normalizeArgs?.({ vm: 1, text })).toThrow(/lone surrogate/);
      }
      expect(vmConsoleWrite.normalizeArgs?.({ vm: 1, text: 'ok 😀' })).toMatchObject({ text: 'ok 😀' });
    });

    it('refuses a key it does not know, and too many keys or characters', () => {
      expect(() => vmConsoleWrite.normalizeArgs?.({ vm: 1, keys: ['enter'] })).toThrow(
        '"keys" holds "enter", which is not a key this tool can send',
      );
      expect(() => vmConsoleWrite.normalizeArgs?.({ vm: 1, keys: ['toString'] })).toThrow(/not a key/);
      expect(() => vmConsoleWrite.normalizeArgs?.({ vm: 1, keys: 'Enter' })).toThrow(/must be a list/);
      expect(() => vmConsoleWrite.normalizeArgs?.({ vm: 1, keys: Array(33).fill('Down') })).toThrow(/at most 32/);
      expect(() => vmConsoleWrite.normalizeArgs?.({ vm: 1, text: 'x'.repeat(1025) })).toThrow(/at most 1024/);
      expect(() => vmConsoleWrite.normalizeArgs?.({ vm: 1, text: '😀'.repeat(1025) })).toThrow(/at most 1024/);
      expect(vmConsoleWrite.normalizeArgs?.({ vm: 1, text: '😀'.repeat(1024) })).toMatchObject({ vm: 1 });
      expect(() => vmConsoleWrite.normalizeArgs?.({ vm: 1, text: 5 })).toThrow('"text" must be a string');
    });

    it('refuses a bound it cannot honour', () => {
      expect(() => vmConsoleWrite.normalizeArgs?.({ vm: 1, text: 'a', wait_seconds: 0 })).toThrow(
        /"wait_seconds" must be a whole number between 1 and 20/,
      );
      expect(() => vmConsoleWrite.normalizeArgs?.({ vm: 1, text: 'a', max_bytes: 65537 })).toThrow(
        /"max_bytes" must be a whole number between 1 and 65536/,
      );
    });

    it('takes a key pause and attributes, and refuses values it cannot read', () => {
      expect(vmConsoleWrite.normalizeArgs?.({ vm: 1, keys: ['Down'], key_delay_ms: 200, attributes: true })).toMatchObject({
        key_delay_ms: 200,
        attributes: true,
      });
      for (const key_delay_ms of [0, 501, 1.5, '100']) {
        expect(() => vmConsoleWrite.normalizeArgs?.({ vm: 1, keys: ['Down'], key_delay_ms })).toThrow(
          /"key_delay_ms" must be a whole number between 1 and 500/,
        );
      }
      expect(() => vmConsoleWrite.normalizeArgs?.({ vm: 1, keys: ['Down'], attributes: 1 })).toThrow(
        '"attributes" must be true or false',
      );
    });

    it('advertises exactly the keys it can send, and the bounds it applies', () => {
      expect(vmConsoleWrite.inputSchema).toMatchObject({
        required: ['vm'],
        properties: {
          text: { maxLength: 1024 },
          keys: { maxItems: 32, items: { enum: Object.keys(CONSOLE_KEYS) } },
          key_delay_ms: { minimum: 1, maximum: 500 },
          attributes: { type: 'boolean' },
          wait_seconds: { minimum: 1, maximum: 20 },
          max_bytes: { minimum: 1, maximum: 65536 },
        },
      });
    });
  });

  describe('key encoding', () => {
    it('sends the text, then each key as an xterm-style terminal does', () => {
      expect(consoleInput('root', ['Enter'])).toBe('root\r');
      expect(consoleInput('', ['Down', 'Up', 'Right', 'Left', 'Tab', 'Escape'])).toBe(
        `${ESC}[B${ESC}[A${ESC}[C${ESC}[D\t${ESC}`,
      );
      expect(consoleInput('', ['Backspace', 'Delete', 'PageDown', 'F1', 'F12', 'Space'])).toBe(
        `\u007f${ESC}[3~${ESC}[6~${ESC}OP${ESC}[24~ `,
      );
    });

    it('sends each Ctrl letter as its control byte', () => {
      expect(consoleInput('', ['Ctrl-A', 'Ctrl-C', 'Ctrl-D', 'Ctrl-Z'])).toBe('\u0001\u0003\u0004\u001a');
      expect(Object.keys(CONSOLE_KEYS).filter((key) => key.startsWith('Ctrl-'))).toHaveLength(26);
    });

    it('has no key that sends the console client its detach byte', () => {
      expect(Object.values(CONSOLE_KEYS).some((bytes) => bytes.includes('\u001d'))).toBe(false);
    });
  });

  describe('plan', () => {
    it('names the VM and states the exact bytes it will send', async () => {
      const { ctx, attach } = wired();
      const steps = await vmConsoleWrite.plan(ctx, { vm: 1, text: 'root', keys: ['Enter'] });
      expect(steps.map((step) => step.method)).toEqual([
        'vm.query',
        'vm.get_console',
        'auth.generate_token',
        '/websocket/shell/',
      ]);
      const send = steps[3];
      expect(send).toMatchObject({
        params: { vm_id: 1, input: 'root\r' },
        summary: 'On the console of "installer" (id 1), type "root", then press Enter',
        kind: 'change',
      });
      expect(send?.description).toContain('sent as one frame of 5 bytes, exactly "root\\r" as UTF-8');
      expect(send?.description).toContain('listen for up to 3 seconds or 16384 bytes');
      expect(send?.caution).toContain('up to erasing disks in an installer');
      expect(steps[2]?.params).toEqual([60, {}, false, true]);
      expect(steps[0]?.description).toContain('to find id 1, and send nothing where no virtual machine has that id');
      expect(steps[0]?.description).toContain('Its state read as `RUNNING` when this plan was made.');
      expect(attach).not.toHaveBeenCalled();
    });

    it('shows a key-only send and an escape sequence unambiguously', async () => {
      const { ctx } = wired();
      const steps = await vmConsoleWrite.plan(ctx, { vm: 1, keys: ['Down', 'Enter'] });
      expect(steps[3]?.summary).toBe('On the console of "installer" (id 1), press Down, Enter');
      expect(steps[3]?.description).toContain('exactly "\\u001b[B\\r" as UTF-8');
    });

    it('states each paced frame and the pause between them', async () => {
      const { ctx } = wired();
      const steps = await vmConsoleWrite.plan(ctx, { vm: 1, text: '1', keys: ['Escape', 'Down', 'Enter'], key_delay_ms: 250 });
      expect(steps[3]?.params).toEqual({
        vm_id: 1,
        input: `1${ESC}${ESC}[B\r`,
        frames: ['1', ESC, `${ESC}[B`, '\r'],
        key_delay_ms: 250,
      });
      expect(steps[3]?.description).toContain(
        'sent as 4 frames 250 ms apart, 6 bytes in all, exactly "1", "\\u001b", "\\u001b[B", "\\r" as UTF-8',
      );
      const one = await vmConsoleWrite.plan(ctx, { vm: 1, keys: ['Enter'], key_delay_ms: 50 });
      expect(one[3]?.description).toContain('sent as one frame of 1 byte, exactly "\\r" as UTF-8');
    });

    it('counts bytes, not characters, for text outside ASCII', async () => {
      const { ctx } = wired();
      const steps = await vmConsoleWrite.plan(ctx, { vm: 1, text: 'Grüße' });
      expect(steps[3]?.description).toContain('one frame of 7 bytes');
    });

    it('refuses a VM that is not running', async () => {
      const { ctx, call } = wired({ ['vm.query']: [vm({ status: { state: 'STOPPED' } })] });
      await expect(vmConsoleWrite.plan(ctx, { vm: 1, keys: ['Enter'] })).rejects.toThrow(
        /"1" is not running \(its state reads as `STOPPED`\)/,
      );
      expect(call).not.toHaveBeenCalledWith('vm.get_console', [1]);
    });

    it('plans for a VM whose state could not be read, and says so', async () => {
      const { ctx } = wired({ ['vm.query']: [vm({ status: null })], ['vm.get_console']: '/dev/pts/3' });
      const steps = await vmConsoleWrite.plan(ctx, { vm: 1, keys: ['Enter'] });
      expect(steps[0]?.description).toContain('Its state could not be read when this plan was made.');
    });

    it('refuses a VM with no serial console', async () => {
      const { ctx } = wired({ ['vm.query']: [vm()], ['vm.get_console']: null });
      await expect(vmConsoleWrite.plan(ctx, { vm: 1, keys: ['Enter'] })).rejects.toThrow(/"1" has no serial console/);
    });

    it('refuses a VM only named like the id asked for', async () => {
      const { ctx } = wired({ ['vm.query']: [vm({ id: 9, name: '1' })], ['vm.get_console']: '/dev/pts/3' });
      await expect(vmConsoleWrite.plan(ctx, { vm: 1, keys: ['Enter'] })).rejects.toThrow(
        'No libvirt-backed virtual machine has id 1 on this system',
      );
    });

    it('finds the VM by its id where another is named like that id', async () => {
      const { ctx, call } = wired({
        ['vm.query']: [vm({ id: 9, name: '5' }), vm({ id: 5, name: 'installer' })],
        ['vm.get_console']: '/dev/pts/3',
      });
      const steps = await vmConsoleWrite.plan(ctx, { vm: 5, keys: ['Enter'] });
      expect(steps[3]?.summary).toBe('On the console of "installer" (id 5), press Enter');
      expect(call).toHaveBeenCalledWith('vm.get_console', [5]);
    });

    it('refuses where no serial console could be found', async () => {
      const { ctx } = failingSystem({ ['vm.query']: [vm()] }, { ['vm.get_console']: new Error('Unable to find console') });
      ctx.system.consoles = { attach: vi.fn() };
      await expect(vmConsoleWrite.plan(ctx, { vm: 1, keys: ['Enter'] })).rejects.toThrow(
        /No serial console could be found for "1"/,
      );
    });

    it('refuses on a deployment with no console seam before asking the system anything', async () => {
      const { ctx, query } = fakeSystem(RUNNING);
      await expect(vmConsoleWrite.plan(ctx, { vm: 1, keys: ['Enter'] })).rejects.toThrow(
        /cannot attach to a VM console, so none can be written to. `vm_console_write` attaches/,
      );
      expect(query).not.toHaveBeenCalled();
    });

    it('names a VM the system reported no name for', async () => {
      const { ctx } = wired({ ['vm.query']: [vm({ name: null })], ['vm.get_console']: '/dev/pts/3' });
      const steps = await vmConsoleWrite.plan(ctx, { vm: 1, keys: ['Enter'] });
      expect(steps[3]?.summary).toBe(
        'On the console of the virtual machine the system reported no name for (id 1), press Enter',
      );
    });
  });

  describe('execute', () => {
    it('sends the input once, reports what the console printed, and detaches', async () => {
      const { ctx, attach, session } = wired();
      const answer = await vmConsoleWrite.execute(ctx, { vm: 1, text: 'root', keys: ['Enter'], wait_seconds: 5 });
      expect(attach).toHaveBeenCalledWith(1, 16384);
      expect(session.send).toHaveBeenCalledTimes(1);
      expect(session.send).toHaveBeenCalledWith('root\r');
      expect(session.collect).toHaveBeenCalledWith(5000);
      expect(session.close).toHaveBeenCalled();
      expect(answer).toEqual({
        source: 'vm',
        id: 1,
        name: 'installer',
        bytes_sent: 5,
        frames_sent: 1,
        complete: true,
        send_error: null,
        wait_seconds: 5,
        max_bytes: 16384,
        output: 'root\nPassword: ',
        bytes_read: 16,
        truncated: false,
        console_ended: false,
        control_sequences_removed: 0,
      });
    });

    it('sends paced keys one frame each, pausing before every frame after the first', async () => {
      vi.useFakeTimers();
      try {
        const { ctx, session } = wired();
        const pending = vmConsoleWrite.execute(ctx, { vm: 1, text: 'a', keys: ['Escape', 'Down'], key_delay_ms: 100 });
        await vi.advanceTimersByTimeAsync(0);
        expect(session.send).toHaveBeenCalledTimes(1);
        expect(session.send).toHaveBeenLastCalledWith('a');
        await vi.advanceTimersByTimeAsync(100);
        expect(session.send).toHaveBeenLastCalledWith(ESC);
        expect(session.collect).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(100);
        expect(session.send).toHaveBeenLastCalledWith(`${ESC}[B`);
        expect(await pending).toMatchObject({ bytes_sent: 5, frames_sent: 3, complete: true, send_error: null });
        expect(session.collect).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('reports, rather than throws, a console that ended part-way through paced keys', async () => {
      const { ctx, session } = wired();
      let sends = 0;
      session.send = vi.fn(() => {
        if (++sends === 2) throw new SerialConsoleError('CLOSED', 1, 'The console of VM 1 has closed');
      });
      const answer = await vmConsoleWrite.execute(ctx, { vm: 1, keys: ['Down', 'Down', 'Enter'], key_delay_ms: 1 });
      expect(answer).toMatchObject({
        bytes_sent: 3,
        frames_sent: 1,
        complete: false,
        send_error: 'The console of VM 1 has closed',
      });
      expect(session.send).toHaveBeenCalledTimes(2);
      expect(session.collect).toHaveBeenCalled();
      expect(session.close).toHaveBeenCalled();
    });

    it('keeps display attributes in the output where asked', async () => {
      const { ctx } = wired(RUNNING, { bytes: new TextEncoder().encode(`${ESC}[7mOK${ESC}[0m`), truncated: false, ended: false });
      expect(await vmConsoleWrite.execute(ctx, { vm: 1, keys: ['Down'], attributes: true })).toMatchObject({
        output: '[[sgr 7]]OK[[sgr 0]]',
        control_sequences_removed: 0,
      });
    });

    it('reads the VM again and refuses, sending nothing, where it stopped since the plan', async () => {
      const { ctx, attach } = wired({ ['vm.query']: [vm({ status: { state: 'STOPPED' } })] });
      await expect(vmConsoleWrite.execute(ctx, { vm: 1, keys: ['Enter'] })).rejects.toThrow(/is not running/);
      expect(attach).not.toHaveBeenCalled();
    });

    it('fails, saying nothing was sent, where the console closed before the send', async () => {
      const { ctx, session } = wired();
      session.send = vi.fn(() => {
        throw new SerialConsoleError('CLOSED', 1, 'The console of VM 1 has closed, so nothing was sent to it');
      });
      await expect(vmConsoleWrite.execute(ctx, { vm: 1, keys: ['Enter'] })).rejects.toThrow('nothing was sent');
      expect(session.collect).not.toHaveBeenCalled();
      expect(session.close).toHaveBeenCalled();
    });

    it('carries the seam\'s refusal to attach', async () => {
      const { ctx } = wired();
      const refusal = new SerialConsoleError('REFUSED', 1, 'The system refused to attach to the console of VM 1: denied');
      ctx.system.consoles = { attach: () => Promise.reject(refusal) };
      await expect(vmConsoleWrite.execute(ctx, { vm: 1, keys: ['Enter'] })).rejects.toThrow(refusal.message);
    });

    it('carries no field the tool does not name', async () => {
      const { ctx } = wired({ ['vm.query']: [vm({ vnc_password: 'SECRET' })], ['vm.get_console']: '/dev/pts/3' });
      const answer = (await vmConsoleWrite.execute(ctx, { vm: 1, keys: ['Enter'] })) as Record<string, unknown>;
      expect(Object.keys(answer)).toEqual([
        'source',
        'id',
        'name',
        'bytes_sent',
        'frames_sent',
        'complete',
        'send_error',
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
  });

  it('is a single-system, full-access, irreversible mutation whose description says nothing sent is masked', () => {
    expect(vmConsoleWrite).toMatchObject({
      mutating: true,
      singleSystem: true,
      requiredRole: Role.Full,
      destructiveness: 'irreversible',
    });
    expect(vmConsoleWrite.description).toContain('THE EFFECT IS WHATEVER THE GUEST DOES WITH THE INPUT');
    expect(vmConsoleWrite.description).toContain('registered `irreversible`: nothing takes a keystroke back');
    expect(vmConsoleWrite.description).toContain('RECORDED VERBATIM IN THE AUDIT TRAIL');
    expect(vmConsoleWrite.description).toContain('never type a password that must stay secret');
  });
});
