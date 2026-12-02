import { SerialConsoleError, type ConsoleFactory } from '@truenas/mcp-base';
import { EMPTY, Observable, of } from 'rxjs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openWebSocket, shellConsoleFactory } from '@/console';
import { startWebSocketServer, type WebSocketServer } from '../tests/helpers/websocket-server';

const TOKEN = 'secret-shell-token';

type SystemClient = Parameters<ConsoleFactory>[1];

let server: WebSocketServer;
let host: string;

beforeAll(async () => {
  server = await startWebSocketServer();
  host = new URL(server.origin).host;
});

afterAll(async () => {
  await server.stop();
});

/** A client that mints `TOKEN`, connected over `hostname$`. */
function fakeClient(hostname$: Observable<string | null>) {
  const call = vi.fn(() => of(TOKEN));
  const client = {
    api: { call },
    connection: { protocol: 'http:', hostname$ },
  } as unknown as SystemClient;
  return { client, call };
}

function consolesFor(client: SystemClient) {
  const consoles = shellConsoleFactory()({ name: 'nas', hostnames: ['192.0.2.1'] }, client);
  if (consoles === undefined) throw new Error('the factory built no console seam');
  return consoles;
}

describe('openWebSocket', () => {
  it('hands over text frames as strings and binary frames as bytes, and reports the close', async () => {
    const events: unknown[] = [];
    let closed: () => void = () => undefined;
    const ended = new Promise<void>((resolve) => {
      closed = resolve;
    });
    const socket = openWebSocket(`ws://${host}/websocket/shell/`, {
      onOpen: () => socket.send('hello'),
      onMessage: (data) => events.push(typeof data === 'string' ? data : Array.from(data)),
      onClose: () => closed(),
      onError: () => undefined,
    });
    const peer = await server.nextPeer();
    expect(await peer.nextText()).toBe('hello');
    peer.sendText('text');
    peer.sendBinary(new Uint8Array([1, 2, 3]));
    peer.close();
    await ended;
    expect(events).toEqual(['text', [1, 2, 3]]);
  });

  // Node 22's WebSocket fires no close after a failed connect, Node 24's does;
  // the attach rejects on the error, so the spec waits for the error alone.
  it('reports a socket that cannot connect as an error, never as open', async () => {
    const seen: string[] = [];
    await new Promise<void>((resolve) => {
      openWebSocket('ws://127.0.0.1:1/websocket/shell/', {
        onOpen: () => seen.push('open'),
        onMessage: () => seen.push('message'),
        onClose: () => seen.push('close'),
        onError: () => {
          seen.push('error');
          resolve();
        },
      });
    });
    expect(seen[0]).toBe('error');
    expect(seen).not.toContain('open');
    expect(seen).not.toContain('message');
  });
});

describe('shellConsoleFactory', () => {
  it('attaches over the host the client is connected to and reads what the console sends', async () => {
    const { client, call } = fakeClient(of(host));
    const attaching = consolesFor(client).attach(4, 1024);
    const peer = await server.nextPeer();
    expect(peer.path).toBe('/websocket/shell/');
    expect(JSON.parse(await peer.nextText())).toEqual({ token: TOKEN, options: { vm_id: 4 } });
    peer.sendText(JSON.stringify({ msg: 'connected', id: 'x' }));
    const session = await attaching;
    peer.sendBinary(new TextEncoder().encode('debian login: '));
    const capture = await session.collect(200);
    expect(new TextDecoder().decode(capture.bytes)).toBe('debian login: ');
    expect(capture).toMatchObject({ truncated: false, ended: false });
    session.close();
    await peer.closed;
    expect(call).toHaveBeenCalledWith('auth.generate_token', [60, {}, false, true]);
  });

  // The middleware writes a frame's data to the console as bytes, so input
  // must arrive as a binary frame; a text frame after the attach ends it.
  it('sends input as a binary frame of its UTF-8 bytes', async () => {
    const { client } = fakeClient(of(host));
    const attaching = consolesFor(client).attach(4, 1024);
    const peer = await server.nextPeer();
    await peer.nextText();
    peer.sendText(JSON.stringify({ msg: 'connected' }));
    const session = await attaching;
    session.send('root\r');
    expect(new TextDecoder().decode(await peer.nextBinary())).toBe('root\r');
    session.close();
    await peer.closed;
  });

  it('refuses a send once the socket is closing, rather than dropping it', async () => {
    const { client } = fakeClient(of(host));
    const attaching = consolesFor(client).attach(4, 1024);
    const peer = await server.nextPeer();
    await peer.nextText();
    peer.sendText(JSON.stringify({ msg: 'connected' }));
    const session = await attaching;
    session.close();
    expect(() => session.send('root\r')).toThrow(
      expect.objectContaining({ reason: 'CLOSED', message: 'The console of VM 4 has closed, so nothing was sent to it' }),
    );
    await peer.closed;
  });

  it('reports the console ending when the system closes it', async () => {
    const { client } = fakeClient(of(host));
    const attaching = consolesFor(client).attach(4, 1024);
    const peer = await server.nextPeer();
    await peer.nextText();
    peer.sendText(JSON.stringify({ msg: 'connected' }));
    const session = await attaching;
    peer.close();
    expect((await session.collect(5000)).ended).toBe(true);
  });

  it('keeps a console attached between reads, and detaches it on stop', async () => {
    const { client } = fakeClient(of(host));
    const consoles = consolesFor(client);
    const kept = consoles.kept;
    if (kept === undefined) throw new Error('the factory built no keeper');
    const starting = kept.start(4);
    const peer = await server.nextPeer();
    await peer.nextText();
    peer.sendText(JSON.stringify({ msg: 'connected' }));
    peer.sendBinary(new TextEncoder().encode('Extracting'));
    await starting;
    const first = await kept.read(4, null, 1024, 500);
    expect(new TextDecoder().decode(first.bytes)).toBe('Extracting');
    peer.sendBinary(new TextEncoder().encode(' done'));
    const output = await kept.read(4, first.end, 1024, 500);
    expect(new TextDecoder().decode(output.bytes)).toBe(' done');
    expect(new TextDecoder().decode((await kept.read(4, null, 1024, 0)).bytes)).toBe('Extracting done');
    kept.stop(4);
    await peer.closed;
  }, 10_000);

  it.each([
    ['reports no host', of(null)],
    ['reports an empty host', of('')],
    ['is closed', EMPTY],
  ])('refuses an attach while the connection %s, minting nothing', async (_case, hostname$) => {
    const { client, call } = fakeClient(hostname$ as Observable<string | null>);
    const error: unknown = await consolesFor(client)
      .attach(4, 1024)
      .then(
        () => undefined,
        (reason: unknown) => reason,
      );
    expect(error).toBeInstanceOf(SerialConsoleError);
    expect((error as SerialConsoleError).message).toBe(
      'The system is not connected, so the console of VM 4 could not be attached',
    );
    expect(call).not.toHaveBeenCalled();
  });

  it('never quotes the token when the socket cannot connect', async () => {
    const { client } = fakeClient(of('127.0.0.1:1'));
    const error: unknown = await consolesFor(client)
      .attach(4, 1024)
      .then(
        () => undefined,
        (reason: unknown) => reason,
      );
    expect(error).toBeInstanceOf(SerialConsoleError);
    expect((error as SerialConsoleError).reason).toBe('TRANSPORT');
    expect(JSON.stringify(error)).not.toContain(TOKEN);
    expect((error as Error).message).not.toContain(TOKEN);
  });
});
