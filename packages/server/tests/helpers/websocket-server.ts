import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';

/**
 * A WebSocket server just large enough for the console specs: the RFC 6455
 * handshake, masked client frames in, unmasked server frames out, no
 * fragmentation and no extensions. Node ships a WebSocket client but no
 * server, and the specs dial a real socket so the client's own framing runs.
 */

const HANDSHAKE_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const TEXT = 0x1;
const BINARY = 0x2;
const CLOSE = 0x8;

/** One connected client, as the server sees it. */
export interface WebSocketPeer {
  /** The path the client asked for. */
  path: string;
  /** The next text frame the client sends. */
  nextText(): Promise<string>;
  /** The next binary frame the client sends. */
  nextBinary(): Promise<Uint8Array>;
  sendText(text: string): void;
  sendBinary(bytes: Uint8Array): void;
  /** Sends a close frame and ends the connection. */
  close(): void;
  /** Resolves when the client has closed its side. */
  closed: Promise<void>;
}

export interface WebSocketServer {
  origin: string;
  /** The next client to connect. */
  nextPeer(): Promise<WebSocketPeer>;
  stop(): Promise<void>;
}

function frame(opcode: number, payload: Uint8Array): Buffer {
  const length = payload.length;
  const header =
    length < 126
      ? Buffer.from([0x80 | opcode, length])
      : Buffer.from([0x80 | opcode, 126, length >> 8, length & 0xff]);
  return Buffer.concat([header, payload]);
}

/** Every whole frame at the front of `buffer`, and what is left after them. */
function parseFrames(buffer: Buffer): { frames: { opcode: number; payload: Buffer }[]; rest: Buffer } {
  const frames: { opcode: number; payload: Buffer }[] = [];
  let at = 0;
  while (buffer.length - at >= 2) {
    const opcode = buffer[at]! & 0x0f;
    let length = buffer[at + 1]! & 0x7f;
    let offset = at + 2;
    if (length === 126) {
      if (buffer.length < offset + 2) break;
      length = buffer.readUInt16BE(offset);
      offset += 2;
    } else if (length === 127) {
      if (buffer.length < offset + 8) break;
      length = Number(buffer.readBigUInt64BE(offset));
      offset += 8;
    }
    if (buffer.length < offset + 4 + length) break;
    const mask = buffer.subarray(offset, offset + 4);
    const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
    for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ mask[i % 4]!;
    frames.push({ opcode, payload });
    at = offset + 4 + length;
  }
  return { frames, rest: buffer.subarray(at) };
}

/** Frames in arrival order, each handed to the first reader waiting or kept for the next. */
function frameQueue<T>(): { put(item: T): void; next(): Promise<T> } {
  const items: T[] = [];
  const waiting: ((item: T) => void)[] = [];
  return {
    put: (item) => {
      const reader = waiting.shift();
      if (reader === undefined) items.push(item);
      else reader(item);
    },
    next: () =>
      new Promise((resolve) => {
        if (items.length > 0) resolve(items.shift() as T);
        else waiting.push(resolve);
      }),
  };
}

function peerOver(socket: Duplex, path: string): WebSocketPeer {
  const texts = frameQueue<string>();
  const binaries = frameQueue<Uint8Array>();
  let pending: Buffer = Buffer.alloc(0);
  let markClosed: () => void = () => undefined;
  const closed = new Promise<void>((resolve) => {
    markClosed = resolve;
  });
  socket.on('data', (chunk: Buffer) => {
    const parsed = parseFrames(Buffer.concat([pending, chunk]));
    pending = parsed.rest;
    for (const { opcode, payload } of parsed.frames) {
      if (opcode === TEXT) {
        texts.put(payload.toString('utf8'));
      } else if (opcode === BINARY) {
        binaries.put(new Uint8Array(payload));
      } else if (opcode === CLOSE) {
        socket.end();
        markClosed();
      }
    }
  });
  socket.on('close', () => markClosed());
  return {
    path,
    nextText: () => texts.next(),
    nextBinary: () => binaries.next(),
    sendText: (text) => socket.write(frame(TEXT, Buffer.from(text, 'utf8'))),
    sendBinary: (bytes) => socket.write(frame(BINARY, bytes)),
    close: () => {
      socket.write(frame(CLOSE, new Uint8Array(0)));
      socket.end();
    },
    closed,
  };
}

/** Starts a server on a free loopback port. */
export async function startWebSocketServer(): Promise<WebSocketServer> {
  const peers: WebSocketPeer[] = [];
  const waiting: ((peer: WebSocketPeer) => void)[] = [];
  const sockets = new Set<Duplex>();
  const http = createServer((_request, response) => {
    response.writeHead(426);
    response.end();
  });
  http.on('upgrade', (request: IncomingMessage, socket: Duplex) => {
    sockets.add(socket);
    const key = request.headers['sec-websocket-key'] ?? '';
    const accept = createHash('sha1').update(key + HANDSHAKE_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const peer = peerOver(socket, request.url ?? '');
    const reader = waiting.shift();
    if (reader === undefined) peers.push(peer);
    else reader(peer);
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const { port } = http.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    nextPeer: () =>
      new Promise((resolve) => {
        const peer = peers.shift();
        if (peer === undefined) waiting.push(resolve);
        else resolve(peer);
      }),
    stop: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => http.close(resolve));
    },
  };
}
