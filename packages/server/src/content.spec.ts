import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { FileContentError, type ContentReaderFactory } from '@truenas/mcp-base';
import { EMPTY, Observable, of } from 'rxjs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { downloadReaderFactory, fetchContent } from '@/content';

const LOG = 'one\ntwo\nthree\n';
const DOWNLOAD = '/_download/7?auth_token=secret-token';

let http: Server;
let host: string;
const requested: string[] = [];

type SystemClient = Parameters<ContentReaderFactory>[1];

beforeAll(async () => {
  http = createServer((request, response) => {
    requested.push(request.url ?? '');
    if (request.url === DOWNLOAD) {
      response.end(LOG);
    } else {
      response.writeHead(404);
      response.end('not here');
    }
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  host = `127.0.0.1:${(http.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => http.close(resolve));
});

/** A client answering what a tail read calls, connected over `hostname$`. */
function fakeClient(hostname$: Observable<string | null>, minted = DOWNLOAD) {
  const call = vi.fn((method: string) => {
    switch (method) {
      case 'filesystem.stat':
        return of({ type: 'FILE', size: Buffer.byteLength(LOG) });
      case 'core.download':
        return of([7, minted]);
      default:
        throw new Error(`unexpected call ${method}`);
    }
  });
  const client = {
    api: { call },
    connection: { protocol: 'http:', hostname$ },
  } as unknown as SystemClient;
  return { client, call };
}

function readerFor(client: SystemClient) {
  const reader = downloadReaderFactory()({ name: 'nas', hostnames: ['192.0.2.1'] }, client);
  if (reader === undefined) throw new Error('the factory built no reader');
  return reader;
}

async function failure(promise: Promise<unknown>): Promise<FileContentError> {
  const error: unknown = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(FileContentError);
  return error as FileContentError;
}

describe('fetchContent', () => {
  it('hands back the status and the body as a byte reader', async () => {
    const response = await fetchContent(`http://${host}${DOWNLOAD}`);
    expect(response.status).toBe(200);
    const chunks: Uint8Array[] = [];
    for (;;) {
      const read = await response.body?.read();
      if (read === undefined || read.done) break;
      if (read.value !== undefined) chunks.push(read.value);
    }
    expect(Buffer.concat(chunks).toString()).toBe(LOG);
  });

  it('answers a failed status with no body', async () => {
    const response = await fetchContent(`http://${host}/elsewhere`);
    expect(response).toEqual({ status: 404, body: null });
  });
});

describe('downloadReaderFactory', () => {
  it('reads a tail over the host the client is connected to', async () => {
    const { client, call } = fakeClient(of(host));
    const tail = await readerFor(client).readTail('/var/log/vm.log', 2);
    expect(tail).toEqual({ path: '/var/log/vm.log', lines: ['two', 'three'], truncated: true });
    expect(call).toHaveBeenCalledWith('core.download', ['filesystem.get', ['/var/log/vm.log'], 'vm.log']);
    expect(requested).toContain(DOWNLOAD);
  });

  it('reads the connected host again on every read', async () => {
    const hosts = ['127.0.0.1:1', host];
    const hostname$ = new Observable<string>((subscriber) => {
      subscriber.next(hosts.shift() ?? host);
      subscriber.complete();
    });
    const { client } = fakeClient(hostname$);
    const reader = readerFor(client);
    // The first host refuses the connection; the second is where the log is.
    const first = await failure(reader.readTail('/var/log/vm.log', 10));
    expect(first.reason).toBe('TRANSPORT');
    const second = await reader.readTail('/var/log/vm.log', 10);
    expect(second.lines).toEqual(['one', 'two', 'three']);
  });

  it.each([
    ['reports no host', of(null)],
    ['reports an empty host', of('')],
    ['is closed', EMPTY],
  ])('refuses a read while the connection %s', async (_case, hostname$) => {
    const { client, call } = fakeClient(hostname$ as Observable<string | null>);
    const error = await failure(readerFor(client).readTail('/var/log/vm.log', 10));
    expect(error.reason).toBe('TRANSPORT');
    expect(error.message).toBe('The system is not connected, so "/var/log/vm.log" could not be downloaded');
    expect(call).not.toHaveBeenCalled();
  });

  it('never quotes the download URL when the download fails', async () => {
    const { client } = fakeClient(of('127.0.0.1:1'));
    const error = await failure(readerFor(client).readTail('/var/log/vm.log', 10));
    expect(error.message).not.toContain('secret-token');
    expect(error.message).not.toContain('_download');
  });

  it('reports the status of a download the system refused', async () => {
    const { client } = fakeClient(of(host), '/_download/8?auth_token=stale');
    const error = await failure(readerFor(client).readTail('/var/log/vm.log', 10));
    expect(error.reason).toBe('TRANSPORT');
    expect(error.message).toBe('Downloading "/var/log/vm.log" failed with HTTP 404');
  });
});
