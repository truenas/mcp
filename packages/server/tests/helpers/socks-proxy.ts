/**
 * Local SOCKS5 proxies for the specs: one that answers CONNECT with a tunnel
 * to the host asked for and records each, with username and password
 * authentication where it is given some, and one that runs a script of the
 * spec's own, to misbehave.
 */

import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';

export interface SocksServer {
  /** `127.0.0.1:<port>`, for a proxy URL. */
  address: string;
  /** The `host:port` of every CONNECT, the host as the client sent it. */
  tunnels: string[];
  close(): Promise<void>;
}

async function listen(server: Server, sockets: Set<Socket>): Promise<Pick<SocksServer, 'address' | 'close'>> {
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    address: `127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        sockets.forEach((socket) => socket.destroy());
        server.close(() => resolve());
      }),
  };
}

/** Collects bytes off a socket until `size` have come. */
function reading(socket: Socket): (size: number) => Promise<Buffer> {
  let buffered = Buffer.alloc(0);
  let waiter: { size: number; resolve: (bytes: Buffer) => void } | undefined;
  const settle = (): void => {
    if (waiter !== undefined && buffered.length >= waiter.size) {
      const { size, resolve } = waiter;
      waiter = undefined;
      resolve(buffered.subarray(0, size));
      buffered = buffered.subarray(size);
    }
  };
  socket.on('data', (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk]);
    settle();
  });
  return (size) =>
    new Promise((resolve) => {
      waiter = { size, resolve };
      settle();
    });
}

function targetOf(type: number, address: Buffer): string {
  if (type === 3) {
    return address.toString();
  }
  if (type === 1) {
    return [...address].join('.');
  }
  return `[${[...Array(8).keys()].map((index) => address.readUInt16BE(index * 2).toString(16)).join(':')}]`;
}

async function serve(
  socket: Socket,
  tunnels: string[],
  sockets: Set<Socket>,
  { credentials, hosts = {} }: SocksOptions,
): Promise<void> {
  const read = reading(socket);
  const [, count = 0] = await read(2);
  const methods = [...(await read(count))];
  const method = credentials === undefined ? 0 : 2;
  if (!methods.includes(method)) {
    socket.end(Buffer.from([5, 0xff]));
    return;
  }
  socket.write(Buffer.from([5, method]));
  if (credentials !== undefined) {
    const [, length = 0] = await read(2);
    const username = (await read(length)).toString();
    const password = (await read((await read(1))[0] ?? 0)).toString();
    const accepted = username === credentials.username && password === credentials.password;
    socket.write(Buffer.from([1, accepted ? 0 : 1]));
    if (!accepted) {
      socket.end();
      return;
    }
  }
  const [, , , type = 0] = await read(4);
  const length = type === 1 ? 4 : type === 4 ? 16 : ((await read(1))[0] ?? 0);
  const target = targetOf(type, await read(length));
  const port = (await read(2)).readUInt16BE(0);
  tunnels.push(`${target}:${port}`);
  const upstream = connect(port, hosts[target] ?? target.replace(/^\[(.*)\]$/, '$1'), () => {
    socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
    socket.removeAllListeners('data');
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  sockets.add(upstream);
  upstream.on('error', () => {
    socket.end(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0]));
  });
}

export interface SocksOptions {
  /** Take only username and password authentication, with these. */
  credentials?: { username: string; password: string };
  /** Names only the proxy resolves, to the address it dials. */
  hosts?: Record<string, string>;
}

/** A working SOCKS5 proxy. */
export async function startSocksProxy(options: SocksOptions = {}): Promise<SocksServer> {
  const tunnels: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => void serve(socket, tunnels, sockets, options));
  return { tunnels, ...(await listen(server, sockets)) };
}

/** A proxy that hands each connection to `script`, which reads with `read` and answers as it likes. */
export async function startScriptedProxy(
  script: (socket: Socket, read: (size: number) => Promise<Buffer>) => Promise<void> | void,
): Promise<SocksServer> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => void script(socket, reading(socket)));
  return { tunnels: [], ...(await listen(server, sockets)) };
}
