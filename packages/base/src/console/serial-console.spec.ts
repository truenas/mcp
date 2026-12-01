import type { TrueNasApiClient } from '@truenas/api-client';
import { of, throwError } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiSurface } from '@/catalog/tool';
import { createShellConsole, SerialConsoleError } from '@/console/serial-console';
import type { ConsoleSocketHandlers, ConsoleSocketOpener } from '@/interfaces';

const TOKEN = 'SECRET-SHELL-TOKEN';

/** A client whose `auth.generate_token` answers `minted`, or fails with it. */
function clientMinting(minted: unknown) {
  const call = vi.fn(() => (minted instanceof Error ? throwError(() => minted) : of(minted)));
  const client = { api: { call } } as unknown as TrueNasApiClient<ApiSurface>;
  return { client, call };
}

/** A socket the test drives: the handlers it was opened with, and what was sent and closed. */
function fakeOpener() {
  const opened: { url: string; handlers: ConsoleSocketHandlers }[] = [];
  const sent: string[] = [];
  const close = vi.fn();
  const open: ConsoleSocketOpener = (url, handlers) => {
    opened.push({ url, handlers });
    return { send: (text) => sent.push(text), close };
  };
  const socket = (): ConsoleSocketHandlers => {
    const last = opened.at(-1);
    if (last === undefined) throw new Error('no socket was opened');
    return last.handlers;
  };
  return { open, opened, sent, close, socket };
}

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const text = (data: Uint8Array): string => new TextDecoder().decode(data);

async function failure(promise: Promise<unknown>): Promise<SerialConsoleError> {
  const error: unknown = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(SerialConsoleError);
  return error as SerialConsoleError;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('createShellConsole', () => {
  /** Starts an attach and lets the token call settle, so the socket is open. */
  async function attaching(baseUrl = 'https://nas.local:8443', maxBytes = 64) {
    const { client, call } = clientMinting(TOKEN);
    const opener = fakeOpener();
    const attach = createShellConsole({ client, baseUrl, open: opener.open }).attach(7, maxBytes);
    await vi.advanceTimersByTimeAsync(0);
    return { attach, call, ...opener };
  }

  it('mints a single-use token and sends it with the VM id in the first frame', async () => {
    const { attach, call, opened, sent, socket } = await attaching();
    expect(call).toHaveBeenCalledWith('auth.generate_token', [60, {}, false, true]);
    expect(opened[0]?.url).toBe('wss://nas.local:8443/websocket/shell/');
    // Nothing is sent before the socket opens.
    expect(sent).toEqual([]);
    socket().onOpen();
    expect(sent.map((frame) => JSON.parse(frame) as unknown)).toEqual([
      { token: TOKEN, options: { vm_id: 7 } },
    ]);
    socket().onMessage(JSON.stringify({ msg: 'connected', id: 'abc' }));
    await expect(attach).resolves.toBeDefined();
  });

  it('opens a plain socket for a plain-HTTP origin', async () => {
    const { opened } = await attaching('http://192.0.2.1');
    expect(opened[0]?.url).toBe('ws://192.0.2.1/websocket/shell/');
  });

  it('keeps the token out of the URL it opens', async () => {
    const { opened } = await attaching();
    expect(opened[0]?.url).not.toContain(TOKEN);
  });

  it('collects binary output for the wait, then answers it', async () => {
    const { attach, socket } = await attaching();
    socket().onOpen();
    socket().onMessage(JSON.stringify({ msg: 'connected' }));
    const session = await attach;
    socket().onMessage(bytes('login: '));
    const collected = session.collect(2000);
    socket().onMessage(bytes('again'));
    await vi.advanceTimersByTimeAsync(2000);
    const capture = await collected;
    expect(text(capture.bytes)).toBe('login: again');
    expect(capture).toMatchObject({ truncated: false, ended: false });
  });

  it('answers each collect with what arrived since the last one', async () => {
    const { attach, socket } = await attaching();
    socket().onMessage(JSON.stringify({ msg: 'connected' }));
    const session = await attach;
    socket().onMessage(bytes('one'));
    const first = session.collect(10);
    await vi.advanceTimersByTimeAsync(10);
    expect(text((await first).bytes)).toBe('one');
    socket().onMessage(bytes('two'));
    const second = session.collect(10);
    await vi.advanceTimersByTimeAsync(10);
    expect(text((await second).bytes)).toBe('two');
  });

  it('stops at the byte bound, keeps no more, and says it was truncated', async () => {
    const { attach, socket } = await attaching(undefined, 4);
    socket().onMessage(JSON.stringify({ msg: 'connected' }));
    const session = await attach;
    const collected = session.collect(60_000);
    socket().onMessage(bytes('abcdef'));
    socket().onMessage(bytes('ghi'));
    // Resolved by the bound, long before the wait.
    const capture = await collected;
    expect(text(capture.bytes)).toBe('abcd');
    expect(capture.truncated).toBe(true);
  });

  it('ends the wait when the console closes, and says so', async () => {
    const { attach, socket } = await attaching();
    socket().onMessage(JSON.stringify({ msg: 'connected' }));
    const session = await attach;
    const collected = session.collect(60_000);
    socket().onMessage(bytes('error: The domain is not running\r\n'));
    socket().onClose();
    const capture = await collected;
    expect(text(capture.bytes)).toBe('error: The domain is not running\r\n');
    expect(capture).toMatchObject({ truncated: false, ended: true });
  });

  it('takes output before a connected frame as the console having attached', async () => {
    const { attach, socket } = await attaching();
    socket().onMessage(bytes('Connected to domain'));
    const session = await attach;
    const collected = session.collect(5);
    await vi.advanceTimersByTimeAsync(5);
    expect(text((await collected).bytes)).toBe('Connected to domain');
  });

  it('treats text that is not the endpoint\'s own JSON as output', async () => {
    const { attach, socket } = await attaching();
    socket().onMessage(JSON.stringify({ msg: 'connected' }));
    const session = await attach;
    socket().onMessage('plain text');
    socket().onMessage('{"msg":"something else"}');
    const collected = session.collect(5);
    await vi.advanceTimersByTimeAsync(5);
    expect(text((await collected).bytes)).toBe('plain text{"msg":"something else"}');
  });

  it('closes the socket when the session is closed', async () => {
    const { attach, socket, close } = await attaching();
    socket().onMessage(JSON.stringify({ msg: 'connected' }));
    (await attach).close();
    expect(close).toHaveBeenCalled();
  });

  it('reports a refused attach with the reason, scrubbed of the token', async () => {
    const { attach, socket, close } = await attaching();
    socket().onMessage(JSON.stringify({ msg: 'failed', error: { error: 13, reason: `Invalid token ${TOKEN}` } }));
    const error = await failure(attach);
    expect(error.reason).toBe('REFUSED');
    expect(error.message).toBe('The system refused to attach to the console of VM 7: Invalid token [token]');
    expect(close).toHaveBeenCalled();
  });

  it.each([
    [{ msg: 'failed', error: { error: 13 } }, '13'],
    [{ msg: 'failed', error: 'denied' }, 'denied'],
    [{ msg: 'failed' }, 'no reason given'],
  ])('reads the reason a refusal gives however it is shaped: %j', async (frame, reason) => {
    const { attach, socket } = await attaching();
    socket().onMessage(JSON.stringify(frame));
    expect((await failure(attach)).message).toContain(`VM 7: ${reason}`);
  });

  it('reports a socket closed before attaching', async () => {
    const { attach, socket } = await attaching();
    socket().onClose();
    const error = await failure(attach);
    expect(error.reason).toBe('CLOSED');
    expect(error.message).toBe('The system closed the console of VM 7 before it attached');
  });

  it('reports a socket that failed before attaching without quoting the failure', async () => {
    const { attach, socket } = await attaching();
    socket().onError(new Error(`connect to wss://nas.local?token=${TOKEN} refused`));
    const error = await failure(attach);
    expect(error.reason).toBe('TRANSPORT');
    expect(error.message).not.toContain(TOKEN);
    expect(error.cause).toBeUndefined();
  });

  it('ignores a socket error once attached; the close that follows ends the session', async () => {
    const { attach, socket } = await attaching();
    socket().onMessage(JSON.stringify({ msg: 'connected' }));
    const session = await attach;
    socket().onError(new Error('reset'));
    socket().onClose();
    expect((await session.collect(60_000)).ended).toBe(true);
  });

  it('reports an opener that throws, leaving no timer behind', async () => {
    const { client } = clientMinting(TOKEN);
    const open: ConsoleSocketOpener = () => {
      throw new Error(`bad url wss://nas?token=${TOKEN}`);
    };
    const error = await failure(createShellConsole({ client, baseUrl: 'https://nas', open }).attach(7, 64));
    expect(error.reason).toBe('TRANSPORT');
    expect(error.message).toBe('The console socket for VM 7 could not be opened');
    expect(error.cause).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives up on an attach that never completes', async () => {
    const { attach, socket, close } = await attaching();
    socket().onOpen();
    const settled = failure(attach);
    await vi.advanceTimersByTimeAsync(10_000);
    const error = await settled;
    expect(error.reason).toBe('TIMEOUT');
    expect(error.message).toBe('The console of VM 7 did not attach within 10 seconds');
    expect(close).toHaveBeenCalled();
  });

  it('reports a token it could not get, before opening anything', async () => {
    const { client } = clientMinting(new Error('Not authorized'));
    const opener = fakeOpener();
    const error = await failure(
      createShellConsole({ client, baseUrl: 'https://nas', open: opener.open }).attach(7, 64),
    );
    expect(error.reason).toBe('TOKEN');
    expect(error.message).toContain('Not authorized');
    expect(opener.opened).toEqual([]);
  });

  it.each([null, '', 42])('reports a token answer of %j as no token', async (minted) => {
    const { client } = clientMinting(minted);
    const opener = fakeOpener();
    const error = await failure(
      createShellConsole({ client, baseUrl: 'https://nas', open: opener.open }).attach(7, 64),
    );
    expect(error.reason).toBe('TOKEN');
    expect(opener.opened).toEqual([]);
  });

  it('refuses a byte bound that bounds nothing', async () => {
    const { client } = clientMinting(TOKEN);
    const shell = createShellConsole({ client, baseUrl: 'https://nas', open: fakeOpener().open });
    for (const maxBytes of [0, -1, 1.5]) {
      await expect(shell.attach(7, maxBytes)).rejects.toThrow(RangeError);
    }
  });

  it('refuses a base URL it cannot parse when it is built', () => {
    const { client } = clientMinting(TOKEN);
    expect(() => createShellConsole({ client, baseUrl: 'not a url', open: fakeOpener().open })).toThrow();
  });
});
