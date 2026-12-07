import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { keepConsoles, KEPT_BYTES } from '@/console/console-keeper';
import type { ConsoleCapture, ConsoleSession, KeptConsoles, VmConsoleAttacher } from '@/interfaces';

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const text = (data: Uint8Array): string => new TextDecoder().decode(data);

/**
 * A session the test feeds: `print` queues output for the next collect, which
 * answers at once where output or the end is queued and otherwise after its wait.
 */
function fakeSession() {
  let queued: Uint8Array[] = [];
  let ended = false;
  let truncated = false;
  let wake: (() => void) | null = null;
  const drain = (): ConsoleCapture => {
    const total = queued.reduce((sum, chunk) => sum + chunk.length, 0);
    const out = new Uint8Array(total);
    let at = 0;
    for (const chunk of queued) {
      out.set(chunk, at);
      at += chunk.length;
    }
    queued = [];
    const capture = { bytes: out, truncated, ended };
    truncated = false;
    return capture;
  };
  const session: ConsoleSession & { closed: boolean } = {
    closed: false,
    collect: vi.fn(
      (waitMs: number) =>
        new Promise<ConsoleCapture>((resolve) => {
          const timer = setTimeout(() => {
            wake = null;
            resolve(drain());
          }, waitMs);
          wake = () => {
            clearTimeout(timer);
            wake = null;
            resolve(drain());
          };
        }),
    ),
    send: vi.fn(),
    close: vi.fn(() => {
      session.closed = true;
      ended = true;
      wake?.();
    }),
  };
  return {
    session,
    print(output: string, cut = false) {
      queued.push(bytes(output));
      truncated ||= cut;
    },
    end() {
      ended = true;
      wake?.();
    },
  };
}

/** An attacher handing out the given sessions in turn, then refusing. */
function attacherOf(...sessions: ReturnType<typeof fakeSession>[]) {
  const attach = vi.fn<VmConsoleAttacher['attach']>(() => {
    const next = sessions.shift();
    return next === undefined ? Promise.reject(new Error('the console is held')) : Promise.resolve(next.session);
  });
  const inner: VmConsoleAttacher = { attach };
  return { inner, attach };
}

function keptOf(consoles: VmConsoleAttacher) {
  if (consoles.kept === undefined) throw new Error('no keeper');
  return consoles.kept;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('keepConsoles', () => {
  it('passes a fresh attach through where nothing is kept', async () => {
    const first = fakeSession();
    const { inner, attach } = attacherOf(first);
    const consoles = keepConsoles(inner);
    expect(await consoles.attach(3, 100)).toBe(first.session);
    expect(attach).toHaveBeenCalledWith(3, 100);
    expect(keptOf(consoles).state(3)).toBeNull();
  });

  it('keeps what the console prints while nobody reads, and reads it from a cursor', async () => {
    const background = fakeSession();
    const kept = keptOf(keepConsoles(attacherOf(background).inner));
    await kept.start(3);
    expect(kept.state(3)).toBe('KEEPING');
    background.print('Extracting...\r\n');
    await vi.advanceTimersByTimeAsync(1_000);
    background.print('Installation Succeeded\r\n');
    await vi.advanceTimersByTimeAsync(1_000);

    const all = await kept.read(3, null, 1024, 3_000);
    expect(text(all.bytes)).toBe('Extracting...\r\nInstallation Succeeded\r\n');
    expect(all).toMatchObject({ start: 0, end: 39, dropped: 0, remaining: 0, gaps: 0, ended: false });

    const later = await kept.read(3, 15, 1024, 3_000);
    expect(text(later.bytes)).toBe('Installation Succeeded\r\n');
    expect(background.session.send).not.toHaveBeenCalled();
  });

  it('answers at once where output is kept past the cursor, and waits only where none is', async () => {
    const background = fakeSession();
    const kept = keptOf(keepConsoles(attacherOf(background).inner));
    await kept.start(3);
    background.print('ready');
    await vi.advanceTimersByTimeAsync(300);

    let answered = false;
    const reading = kept.read(3, 5, 1024, 3_000).then((output) => {
      answered = true;
      return output;
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(answered).toBe(false);
    background.print('!');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(text((await reading).bytes)).toBe('!');
  });

  it('ends a wait early once max bytes are kept past the cursor', async () => {
    const background = fakeSession();
    const kept = keptOf(keepConsoles(attacherOf(background).inner));
    await kept.start(3);
    const reading = kept.read(3, null, 4, 20_000);
    background.print('abcdef');
    await vi.advanceTimersByTimeAsync(300);
    const output = await reading;
    expect(text(output.bytes)).toBe('abcd');
    expect(output).toMatchObject({ end: 4, remaining: 2 });
  });

  it('reports what the bounded buffer dropped, rather than presenting the rest as complete', async () => {
    const background = fakeSession();
    const kept = keptOf(keepConsoles(attacherOf(background).inner));
    await kept.start(3);
    background.print('x'.repeat(KEPT_BYTES));
    await vi.advanceTimersByTimeAsync(300);
    background.print('tail');
    await vi.advanceTimersByTimeAsync(300);

    const output = await kept.read(3, 0, 10, 0);
    expect(output).toMatchObject({ start: 4, dropped: 4, end: 14, remaining: KEPT_BYTES - 10 });
    expect(text((await kept.read(3, KEPT_BYTES, 10, 0)).bytes)).toBe('tail');
  });

  it('marks a gap where a collect hit its bound', async () => {
    const background = fakeSession();
    const kept = keptOf(keepConsoles(attacherOf(background).inner));
    await kept.start(3);
    background.print('abc', true);
    await vi.advanceTimersByTimeAsync(300);
    background.print('def');
    await vi.advanceTimersByTimeAsync(300);
    expect(await kept.read(3, null, 1024, 0)).toMatchObject({ gaps: 1 });
    expect(await kept.read(3, 3, 1024, 0)).toMatchObject({ gaps: 1 });
    expect(await kept.read(3, 0, 3, 0)).toMatchObject({ gaps: 0 });
  });

  it('refuses a cursor past what was kept, and a read of a VM nothing is kept for', async () => {
    const background = fakeSession();
    const kept = keptOf(keepConsoles(attacherOf(background).inner));
    await expect(kept.read(3, null, 10, 0)).rejects.toThrow('Nothing is kept for the console of VM 3');
    await kept.start(3);
    background.print('ab');
    await vi.advanceTimersByTimeAsync(300);
    await expect(kept.read(3, 5, 10, 0)).rejects.toThrow(
      'Position 5 is past the end of what is kept for the console of VM 3, at position 2',
    );
  });

  it('stops keeping when the console ends, and keeps what it had for reading', async () => {
    const background = fakeSession();
    const kept = keptOf(keepConsoles(attacherOf(background).inner));
    await kept.start(3);
    background.print('Power down.');
    background.end();
    await vi.advanceTimersByTimeAsync(300);
    expect(kept.state(3)).toBe('ENDED');
    expect(background.session.closed).toBe(true);
    const output = await kept.read(3, null, 1024, 20_000);
    expect(output).toMatchObject({ ended: true });
    expect(text(output.bytes)).toBe('Power down.');
  });

  it('ends a waiting read when the console ends', async () => {
    const background = fakeSession();
    const kept = keptOf(keepConsoles(attacherOf(background).inner));
    await kept.start(3);
    const reading = kept.read(3, null, 1024, 20_000);
    background.end();
    await vi.advanceTimersByTimeAsync(300);
    expect(await reading).toMatchObject({ ended: true, end: 0 });
  });

  it('treats a collect that fails as the console ending', async () => {
    const background = fakeSession();
    background.session.collect = vi.fn(() => Promise.reject(new Error('broken')));
    const kept = keptOf(keepConsoles(attacherOf(background).inner));
    await kept.start(3);
    await vi.advanceTimersByTimeAsync(0);
    expect(kept.state(3)).toBe('ENDED');
  });

  it('attaches an ended console again on start, keeping its output and marking the gap', async () => {
    const first = fakeSession();
    const second = fakeSession();
    const { inner, attach } = attacherOf(first, second);
    const kept = keptOf(keepConsoles(inner));
    await kept.start(3);
    first.print('before');
    first.end();
    await vi.advanceTimersByTimeAsync(300);
    await kept.start(3);
    expect(kept.state(3)).toBe('KEEPING');
    second.print('after');
    await vi.advanceTimersByTimeAsync(300);
    const output = await kept.read(3, 0, 1024, 0);
    expect(text(output.bytes)).toBe('beforeafter');
    expect(output.gaps).toBe(1);
    expect(attach).toHaveBeenCalledTimes(2);
  });

  it('reads from the latest attach of an ended console where no cursor is given', async () => {
    const first = fakeSession();
    const second = fakeSession();
    const kept = keptOf(keepConsoles(attacherOf(first, second).inner));
    await kept.start(3);
    first.print('old boot');
    first.end();
    await vi.advanceTimersByTimeAsync(300);
    await kept.start(3);
    second.print('new boot');
    await vi.advanceTimersByTimeAsync(300);
    const output = await kept.read(3, null, 1024, 0);
    expect(text(output.bytes)).toBe('new boot');
    expect(output).toMatchObject({ start: 8, end: 16, dropped: 0, gaps: 1 });
  });

  it('reports what the bounded buffer dropped since the latest attach, where no cursor is given', async () => {
    const first = fakeSession();
    const second = fakeSession();
    const kept = keptOf(keepConsoles(attacherOf(first, second).inner));
    await kept.start(3);
    first.print('old boot');
    first.end();
    await vi.advanceTimersByTimeAsync(300);
    await kept.start(3);
    second.print('x'.repeat(KEPT_BYTES + 4));
    await vi.advanceTimersByTimeAsync(300);
    const output = await kept.read(3, null, 10, 0);
    expect(output).toMatchObject({ start: 12, dropped: 4, end: 22 });
  });

  it('attaches once for a start already under way or a console already kept', async () => {
    const background = fakeSession();
    const { inner, attach } = attacherOf(background);
    const kept = keptOf(keepConsoles(inner));
    await Promise.all([kept.start(3), kept.start(3)]);
    await kept.start(3);
    expect(attach).toHaveBeenCalledTimes(1);
  });

  it('rejects a start whose attach fails, keeping nothing', async () => {
    const kept = keptOf(keepConsoles(attacherOf().inner));
    await expect(kept.start(3)).rejects.toThrow('the console is held');
    expect(kept.state(3)).toBeNull();
  });

  it('detaches and forgets on stop', async () => {
    const background = fakeSession();
    const kept = keptOf(keepConsoles(attacherOf(background).inner));
    await kept.start(3);
    background.print('abc');
    kept.stop(3);
    kept.stop(3);
    await vi.advanceTimersByTimeAsync(300);
    expect(background.session.closed).toBe(true);
    expect(kept.state(3)).toBeNull();
  });

  it('steps aside for a fresh attach, keeps what it collects, and keeps its attach once closed', async () => {
    const background = fakeSession();
    const fresh = fakeSession();
    const { inner, attach } = attacherOf(background, fresh);
    const consoles = keepConsoles(inner);
    const kept = keptOf(consoles);
    await kept.start(3);
    background.print('login: ');
    await vi.advanceTimersByTimeAsync(300);

    const attaching = consoles.attach(3, 100);
    await vi.advanceTimersByTimeAsync(0);
    const session = await attaching;
    expect(background.session.closed).toBe(true);
    // The keeper's own bound, since the keeper collects this session after the caller.
    expect(attach).toHaveBeenLastCalledWith(3, 65536);

    session.send('root\r');
    expect(fresh.session.send).toHaveBeenCalledWith('root\r');
    fresh.print('root\r\nPassword: ');
    const collecting = session.collect(3_000);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(text((await collecting).bytes)).toBe('root\r\nPassword: ');
    session.close();
    session.close();
    expect(fresh.session.closed).toBe(false);

    fresh.print('\r\n# ');
    await vi.advanceTimersByTimeAsync(300);
    const output = await kept.read(3, null, 1024, 0);
    expect(text(output.bytes)).toBe('login: root\r\nPassword: \r\n# ');
    expect(output.gaps).toBe(1);
    expect(kept.state(3)).toBe('KEEPING');
  });

  it('gives a fresh attach at most its bound, ending its wait there, and keeps everything', async () => {
    const background = fakeSession();
    const fresh = fakeSession();
    const consoles = keepConsoles(attacherOf(background, fresh).inner);
    const kept = keptOf(consoles);
    await kept.start(3);
    const session = await consoles.attach(3, 4);
    fresh.print('abcdef');
    const collecting = session.collect(20_000);
    await vi.advanceTimersByTimeAsync(300);
    const capture = await collecting;
    expect(text(capture.bytes)).toBe('abcd');
    expect(capture).toMatchObject({ truncated: true, ended: false });
    session.close();
    fresh.print('ghi');
    await vi.advanceTimersByTimeAsync(300);
    expect(text((await kept.read(3, null, 1024, 0)).bytes)).toBe('abcdefghi');
  });

  it('answers a fresh attach\'s collect at once where the console has ended', async () => {
    const background = fakeSession();
    const fresh = fakeSession();
    const consoles = keepConsoles(attacherOf(background, fresh).inner);
    await keptOf(consoles).start(3);
    const session = await consoles.attach(3, 100);
    fresh.print('bye');
    fresh.end();
    const collecting = session.collect(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(await collecting).toMatchObject({ truncated: false, ended: true });
  });

  it('goes on from where a stopped keeping ended, so an old cursor reads as dropped', async () => {
    const first = fakeSession();
    const second = fakeSession();
    const kept = keptOf(keepConsoles(attacherOf(first, second).inner));
    await kept.start(3);
    first.print('old output');
    await vi.advanceTimersByTimeAsync(300);
    kept.stop(3);
    await kept.start(3);
    const reading = kept.read(3, null, 1024, 1_000);
    second.print('new');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await reading).toMatchObject({ start: 10, end: 13 });
    const stale = await kept.read(3, 4, 1024, 0);
    expect(stale).toMatchObject({ start: 10, dropped: 6 });
    expect(text(stale.bytes)).toBe('new');
    const atStop = await kept.read(3, 10, 1024, 0);
    expect(atStop).toMatchObject({ start: 10, dropped: 0, gaps: 1 });
    expect(text(atStop.bytes)).toBe('new');
  });

  it('starts a first keeping with no gap', async () => {
    const background = fakeSession();
    const kept = keptOf(keepConsoles(attacherOf(background).inner));
    await kept.start(3);
    background.print('hello');
    await vi.advanceTimersByTimeAsync(300);
    expect(await kept.read(3, 0, 1024, 0)).toMatchObject({ start: 0, dropped: 0, gaps: 0 });
  });

  it('stops every kept console on stopAll', async () => {
    const one = fakeSession();
    const two = fakeSession();
    const kept = keptOf(keepConsoles(attacherOf(one, two).inner));
    await kept.start(3);
    await kept.start(4);
    kept.stopAll();
    expect(one.session.closed).toBe(true);
    expect(two.session.closed).toBe(true);
    expect([kept.state(3), kept.state(4)]).toEqual([null, null]);
  });

  it.each([
    ['stop', (kept: KeptConsoles) => kept.stop(3)],
    ['stopAll', (kept: KeptConsoles) => kept.stopAll()],
  ])('closes the attach of a start that %s overtook, keeping nothing', async (_name, stop) => {
    const background = fakeSession();
    let attached: (session: ConsoleSession) => void = () => undefined;
    const attach = vi.fn<VmConsoleAttacher['attach']>(
      () => new Promise((resolve) => (attached = resolve)),
    );
    const kept = keptOf(keepConsoles({ attach }));
    const starting = kept.start(3);
    stop(kept);
    attached(background.session);
    await starting;
    expect(background.session.closed).toBe(true);
    expect(kept.state(3)).toBeNull();
  });

  it('attaches the keeper again where the fresh attach fails', async () => {
    const background = fakeSession();
    const again = fakeSession();
    const attach = vi.fn<VmConsoleAttacher['attach']>();
    attach
      .mockResolvedValueOnce(background.session)
      .mockRejectedValueOnce(new Error('refused'))
      .mockResolvedValueOnce(again.session);
    const consoles = keepConsoles({ attach });
    const kept = keptOf(consoles);
    await kept.start(3);
    await expect(consoles.attach(3, 100)).rejects.toThrow('refused');
    await vi.advanceTimersByTimeAsync(0);
    again.print('back');
    await vi.advanceTimersByTimeAsync(300);
    expect(text((await kept.read(3, null, 1024, 0)).bytes)).toBe('back');
    expect(kept.state(3)).toBe('KEEPING');
  });

  it('ends the keeping where attaching again fails too', async () => {
    const background = fakeSession();
    const attach = vi.fn<VmConsoleAttacher['attach']>();
    attach.mockResolvedValueOnce(background.session).mockRejectedValue(new Error('refused'));
    const consoles = keepConsoles({ attach });
    const kept = keptOf(consoles);
    await kept.start(3);
    await expect(consoles.attach(3, 100)).rejects.toThrow('refused');
    await vi.advanceTimersByTimeAsync(0);
    expect(kept.state(3)).toBe('ENDED');
  });

  it('closes a fresh session it would have kept once the keeping was stopped', async () => {
    const background = fakeSession();
    const fresh = fakeSession();
    const consoles = keepConsoles(attacherOf(background, fresh).inner);
    const kept = keptOf(consoles);
    await kept.start(3);
    const session = await consoles.attach(3, 100);
    kept.stop(3);
    session.close();
    expect(fresh.session.closed).toBe(true);
  });
});
