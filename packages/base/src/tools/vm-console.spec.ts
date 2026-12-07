import { describe, expect, it, vi } from 'vitest';
import { SerialConsoleError } from '@/console/serial-console';
import type { ConsoleCapture, ConsoleSession, KeptConsoles, KeptOutput, KeptState } from '@/interfaces';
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
      from_kept_output: false,
      keeping: false,
      output_from: null,
      next_since: null,
      dropped_bytes: null,
      more_kept_bytes: null,
      possible_gaps: null,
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

  it('keeps display attributes as markers where asked, and refuses an attributes value it cannot read', async () => {
    const raw = `${ESC}[1;1H${ESC}[7mDHCP${ESC}[0m Static`;
    const { ctx } = wired(undefined, capture({ bytes: new TextEncoder().encode(raw) }));
    expect(await vmConsoleRead.handler(ctx, { vm: 1, attributes: true })).toMatchObject({
      output: '[[sgr 7]]DHCP[[sgr 0]] Static',
      control_sequences_removed: 1,
    });
    expect(await vmConsoleRead.handler(ctx, { vm: 1 })).toMatchObject({ output: 'DHCP Static' });
    await expect(vmConsoleRead.handler(ctx, { vm: 1, attributes: 'yes' })).rejects.toThrow(
      '"attributes" must be true or false',
    );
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
      'from_kept_output',
      'keeping',
      'output_from',
      'next_since',
      'dropped_bytes',
      'more_kept_bytes',
      'possible_gaps',
    ]);
    expect(JSON.stringify(answer)).not.toContain('SECRET');
    expect(JSON.stringify(answer)).not.toContain('/dev/pts');
  });

  it('says a deployment that cannot keep a console cannot take keep or since', async () => {
    const { ctx, attach } = wired();
    for (const args of [{ keep: true }, { since: 0 }]) {
      await expect(vmConsoleRead.handler(ctx, { vm: 1, ...args })).rejects.toThrow(
        /cannot keep a VM console attached, so `keep` and `since` cannot be used/,
      );
    }
    expect(attach).not.toHaveBeenCalled();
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

const kept = (over: Partial<KeptOutput> = {}): KeptOutput => ({
  bytes: new TextEncoder().encode('Installation Succeeded'),
  start: 10,
  end: 32,
  dropped: 0,
  remaining: 0,
  gaps: 0,
  ended: false,
  ...over,
});

/** A system whose console seam keeps consoles: `state` starts as given, `start` makes it `KEEPING`. */
function keptWired(
  initial: KeptState,
  responses: Partial<Record<string, unknown>> = { ['vm.query']: [vm()], ['vm.get_console']: '/dev/pts/3' },
  answer: KeptOutput = kept(),
) {
  const wiring = wired(responses);
  let state: KeptState = initial;
  const keeper: KeptConsoles = {
    state: vi.fn(() => state),
    start: vi.fn(() => {
      state = 'KEEPING';
      return Promise.resolve();
    }),
    read: vi.fn(() => Promise.resolve(answer)),
    stop: vi.fn(() => {
      state = null;
    }),
    stopAll: vi.fn(),
  };
  wiring.ctx.system.consoles = { attach: wiring.attach, kept: keeper };
  return { ...wiring, keeper };
}

describe('vm_console_read of kept output', () => {
  it('starts keeping the console and reads what is kept, attaching nothing itself', async () => {
    const { ctx, keeper, attach } = keptWired(null);
    expect(await vmConsoleRead.handler(ctx, { vm: 'installer', keep: true })).toEqual({
      source: 'vm',
      id: 1,
      name: 'installer',
      wait_seconds: 3,
      max_bytes: 16384,
      output: 'Installation Succeeded',
      bytes_read: 22,
      truncated: false,
      console_ended: false,
      control_sequences_removed: 0,
      from_kept_output: true,
      keeping: true,
      output_from: 10,
      next_since: 32,
      dropped_bytes: 0,
      more_kept_bytes: 0,
      possible_gaps: 0,
    });
    expect(keeper.start).toHaveBeenCalledWith(1);
    expect(keeper.read).toHaveBeenCalledWith(1, null, 16384, 3000);
    expect(attach).not.toHaveBeenCalled();
  });

  it('reads from the cursor it was given, without starting anything', async () => {
    const { ctx, keeper } = keptWired('KEEPING');
    await vmConsoleRead.handler(ctx, { vm: 1, since: 10, wait_seconds: 20, max_bytes: 100 });
    expect(keeper.start).not.toHaveBeenCalled();
    expect(keeper.read).toHaveBeenCalledWith(1, 10, 100, 20_000);
  });

  it('reads kept output wherever some is kept, even with keep omitted', async () => {
    const { ctx, keeper, attach } = keptWired('KEEPING');
    expect(await vmConsoleRead.handler(ctx, { vm: 1 })).toMatchObject({ from_kept_output: true, keeping: true });
    expect(keeper.read).toHaveBeenCalled();
    expect(attach).not.toHaveBeenCalled();
  });

  it('reports output left out by the bound, dropped, or across a gap', async () => {
    const { ctx } = keptWired('KEEPING', undefined, kept({ dropped: 5, remaining: 7, gaps: 2 }));
    expect(await vmConsoleRead.handler(ctx, { vm: 1, since: 5 })).toMatchObject({
      truncated: true,
      dropped_bytes: 5,
      more_kept_bytes: 7,
      possible_gaps: 2,
    });
  });

  it('stops keeping after the read where keep is false', async () => {
    const { ctx, keeper } = keptWired('KEEPING');
    expect(await vmConsoleRead.handler(ctx, { vm: 1, keep: false })).toMatchObject({
      from_kept_output: true,
      keeping: false,
    });
    expect(keeper.stop).toHaveBeenCalledWith(1);
  });

  it('reads an ended console\'s kept output while the VM is stopped', async () => {
    const { ctx, keeper, call } = keptWired(
      'ENDED',
      { ['vm.query']: [vm({ status: { state: 'STOPPED' } })] },
      kept({ ended: true }),
    );
    expect(await vmConsoleRead.handler(ctx, { vm: 1 })).toMatchObject({ console_ended: true, keeping: false });
    expect(keeper.start).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalledWith('vm.get_console', [1]);
  });

  it('attaches an ended console again where keep is true, checking the VM first', async () => {
    const { ctx, keeper, call } = keptWired('ENDED');
    await vmConsoleRead.handler(ctx, { vm: 1, keep: true });
    expect(call).toHaveBeenCalledWith('vm.get_console', [1]);
    expect(keeper.start).toHaveBeenCalledWith(1);
  });

  it('refuses to start keeping a VM that is not running', async () => {
    const { ctx, keeper } = keptWired(null, { ['vm.query']: [vm({ status: { state: 'STOPPED' } })] });
    await expect(vmConsoleRead.handler(ctx, { vm: 1, keep: true })).rejects.toThrow(/is not running/);
    expect(keeper.start).not.toHaveBeenCalled();
  });

  it('attaches fresh where nothing is kept and keep is not true', async () => {
    for (const keep of [undefined, false]) {
      const { ctx, keeper, attach } = keptWired(null);
      expect(await vmConsoleRead.handler(ctx, { vm: 1, keep })).toMatchObject({ from_kept_output: false });
      expect(attach).toHaveBeenCalledWith(1, 16384);
      expect(keeper.read).not.toHaveBeenCalled();
      expect(keeper.stop).not.toHaveBeenCalled();
    }
  });

  it('refuses a cursor where nothing is kept, saying how to start keeping', async () => {
    const { ctx, attach } = keptWired(null);
    await expect(vmConsoleRead.handler(ctx, { vm: 'installer', since: 0 })).rejects.toThrow(
      'No output is kept for "installer", so there is nothing to read from "since"; `keep: true` starts keeping it.',
    );
    expect(attach).not.toHaveBeenCalled();
  });

  it('refuses keep and since values it cannot read', async () => {
    const { ctx } = keptWired('KEEPING');
    for (const keep of ['yes', 1]) {
      await expect(vmConsoleRead.handler(ctx, { vm: 1, keep })).rejects.toThrow('"keep" must be true or false');
    }
    for (const since of [-1, 1.5, '3']) {
      await expect(vmConsoleRead.handler(ctx, { vm: 1, since })).rejects.toThrow(/"since" must be a whole number/);
    }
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

  describe('with attributes', () => {
    const marked = (raw: string) => consoleText(new TextEncoder().encode(raw), true);

    it('keeps each SGR sequence as a marker of its parameters, uncounted', () => {
      expect(marked(`${ESC}[7m1) Configure${ESC}[27m\n2) Reset${ESC}[0;37;44m`)).toEqual({
        text: '[[sgr 7]]1) Configure[[sgr 27]]\n2) Reset[[sgr 0;37;44]]',
        removed: 0,
      });
    });

    it('reads an SGR with no parameters as the reset', () => {
      expect(marked(`a${ESC}[mb`)).toEqual({ text: 'a[[sgr 0]]b', removed: 0 });
    });

    it('keeps colon sub-parameters, as an extended colour sends them', () => {
      expect(marked(`${ESC}[38:5:196mx`)).toEqual({ text: '[[sgr 38:5:196]]x', removed: 0 });
    });

    it('still removes cursor movement, private and intermediate sequences, and an SGR cut off', () => {
      expect(marked(`${ESC}[2;5H${ESC}[>4;1m${ESC}[ q${ESC}]0;t\u0007a${ESC}[7`)).toEqual({ text: 'a', removed: 5 });
    });
  });
});
