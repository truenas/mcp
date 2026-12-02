import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FileTransferer, FileTransfererFactory, FileTransferStatus } from '@truenas/mcp-base';
import { NEVER, Observable, of, throwError } from 'rxjs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fileTransfererFactory, type TransferOptions } from '@/transfers';

type SystemClient = Parameters<FileTransfererFactory>[1];

const ISO = Buffer.from('an installer image, small enough for a test\n'.repeat(500));
const SUM = createHash('sha256').update(ISO).digest('hex');
const PATH = '/mnt/tank/isos/debian.iso';

interface Upload {
  url: string;
  data: unknown;
  file: Buffer;
  fileName: string | null;
}

let http: Server;
let host: string;
let uploads: Upload[];
let uploadAnswer: { status: number; body: string };
let uploadHangs: boolean;
let tmp: string;
/** A port nothing listens on. */
let deadPort: number;

async function bodyOf(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

beforeAll(async () => {
  http = createServer((request, response) => {
    void (async () => {
      const url = request.url ?? '';
      if (url === '/debian.iso') {
        response.writeHead(200, { 'content-length': ISO.length });
        response.end(request.method === 'HEAD' ? undefined : ISO);
      } else if (url === '/unsized.iso') {
        response.writeHead(200, { 'transfer-encoding': 'chunked' });
        response.end(request.method === 'HEAD' ? undefined : ISO);
      } else if (url === '/short.iso') {
        // Declares more than it sends, then ends the socket.
        response.writeHead(200, { 'content-length': ISO.length * 2 });
        response.write(ISO);
        setTimeout(() => response.socket?.destroy(), 20);
      } else if (url === '/stall.iso') {
        // One byte, then nothing.
        response.writeHead(200, { 'transfer-encoding': 'chunked' });
        response.write('x');
      } else if (url === '/trickle.iso') {
        // A byte every 10 ms, without end.
        response.writeHead(200, { 'transfer-encoding': 'chunked' });
        const drip = setInterval(() => response.write('x'), 10);
        response.on('close', () => clearInterval(drip));
      } else if (url === '/silent.iso') {
        // No answer at all.
      } else if (url.startsWith('/_upload')) {
        const body = await bodyOf(request);
        if (uploadHangs) return;
        const form = await new Response(body, {
          headers: { 'content-type': request.headers['content-type'] ?? '' },
        }).formData();
        const file = form.get('file') as File;
        uploads.push({
          url,
          data: JSON.parse(String(form.get('data'))),
          file: Buffer.from(await file.arrayBuffer()),
          fileName: file.name,
        });
        response.writeHead(uploadAnswer.status, { 'content-type': 'application/json' });
        response.end(uploadAnswer.body);
      } else {
        response.writeHead(404);
        response.end('not here');
      }
    })();
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  host = `127.0.0.1:${(http.address() as AddressInfo).port}`;
  const closed = createServer();
  await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
  deadPort = (closed.address() as AddressInfo).port;
  await new Promise((resolve) => closed.close(resolve));
});

afterAll(async () => {
  http.closeAllConnections();
  await new Promise((resolve) => http.close(resolve));
});

beforeEach(() => {
  uploads = [];
  uploadAnswer = { status: 200, body: JSON.stringify({ job_id: 41 }) };
  uploadHangs = false;
  tmp = mkdtempSync(join(tmpdir(), 'transfers-spec-'));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const ENOENT = Object.assign(new Error('No such file'), { errname: 'ENOENT' });

interface ClientOptions {
  stat?: () => Observable<unknown>;
  token?: Observable<unknown>;
  job?: Observable<unknown>;
  hostname$?: Observable<string | null>;
}

function fakeClient(options: ClientOptions = {}) {
  const call = vi.fn((method: string) => {
    switch (method) {
      case 'filesystem.stat':
        return options.stat?.() ?? throwError(() => ENOENT);
      case 'auth.generate_token':
        return options.token ?? of('single-use-token');
      default:
        throw new Error(`unexpected call ${method}`);
    }
  });
  const trackJob = vi.fn(() => options.job ?? of({ id: 41, state: 'RUNNING' }, { id: 41, state: 'SUCCESS' }));
  const client = {
    api: { call, trackJob },
    connection: { protocol: 'http:', hostname$: options.hostname$ ?? of(host) },
  } as unknown as SystemClient;
  return { client, call, trackJob };
}

function transfererFor(client: SystemClient, options: Omit<TransferOptions, 'tmpDir'> = {}) {
  const transfers = fileTransfererFactory({ tmpDir: tmp, ...options })({ name: 'nas', hostnames: [host] }, client);
  if (transfers === undefined) throw new Error('the factory built no transferer');
  return transfers;
}

async function ended(transfers: FileTransferer, id: string): Promise<FileTransferStatus> {
  const status = await transfers.watch(id, 10_000);
  if (status === null || status.endedAt === null) throw new Error('the transfer did not end');
  return status;
}

describe('a transfer that runs too long or brings too much', () => {
  const request = (path: string, maxBytes: number | null = null) => ({
    url: `http://${host}${path}`,
    path: PATH,
    sha256: null,
    maxBytes,
  });

  it.each([
    ['/debian.iso', `The URL declares ${ISO.length} bytes, more than the ${ISO.length - 1} available`],
    ['/unsized.iso', `more than the ${ISO.length - 1} bytes available where the file goes arrived`],
  ])('fails %s where it is larger than the space, writing nothing', async (path, message) => {
    const transfers = transfererFor(fakeClient().client);
    const status = await ended(transfers, transfers.start(request(path, ISO.length - 1)).id);
    expect(status).toMatchObject({ phase: 'FAILED', failure: 'DOWNLOAD' });
    expect(status.error).toContain(message);
    expect(uploads).toEqual([]);
    expect(readdirSync(tmp)).toEqual([]);
  });

  it('fails a download where nothing arrives for the stall bound', async () => {
    const transfers = transfererFor(fakeClient().client, { stallTimeoutMs: 100 });
    const status = await ended(transfers, transfers.start(request('/stall.iso')).id);
    expect(status).toMatchObject({ failure: 'DOWNLOAD', downloadedBytes: 1 });
    expect(status.error).toBe('The download stopped after 1 bytes (nothing arrived for 0 seconds)');
    expect(readdirSync(tmp)).toEqual([]);
  });

  it('fails a download that keeps arriving past the overall bound', async () => {
    const transfers = transfererFor(fakeClient().client, { downloadTimeoutMs: 150 });
    const status = await ended(transfers, transfers.start(request('/trickle.iso')).id);
    expect(status).toMatchObject({ failure: 'DOWNLOAD' });
    expect(status.error).toContain('(it ran past 0 seconds)');
  });

  it('fails a download whose answer never starts', async () => {
    const transfers = transfererFor(fakeClient().client, { stallTimeoutMs: 100 });
    const status = await ended(transfers, transfers.start(request('/silent.iso')).id);
    expect(status).toMatchObject({ failure: 'DOWNLOAD', error: 'The download could not start (nothing arrived for 0 seconds)' });
  });

  it('fails an upload the system never answers, without quoting its URL', async () => {
    uploadHangs = true;
    const transfers = transfererFor(fakeClient().client, { uploadTimeoutMs: 150 });
    const status = await ended(transfers, transfers.start(request('/debian.iso')).id);
    expect(status).toMatchObject({ failure: 'UPLOAD', error: 'The upload failed (it ran past 0 seconds)' });
  });
});

describe('a transfer', () => {
  it('downloads, checks, uploads with a single-use token and follows the write job', async () => {
    const { client, call, trackJob } = fakeClient();
    const transfers = transfererFor(client);
    const started = transfers.start({ url: `http://${host}/debian.iso`, path: PATH, sha256: SUM, maxBytes: ISO.length });
    expect(started).toMatchObject({ phase: 'DOWNLOADING', path: PATH, expectedSha256: SUM, endedAt: null });

    const status = await ended(transfers, started.id);
    expect(status).toMatchObject({
      phase: 'SUCCEEDED',
      failure: null,
      error: null,
      totalBytes: ISO.length,
      downloadedBytes: ISO.length,
      sha256: SUM,
      uploadJobId: 41,
    });
    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.url).toBe('/_upload?auth_token=single-use-token');
    expect(uploads[0]?.data).toEqual({ method: 'filesystem.put', params: [PATH, { append: false }] });
    expect(uploads[0]?.fileName).toBe('debian.iso');
    expect(uploads[0]?.file.equals(ISO)).toBe(true);
    expect(call).toHaveBeenCalledWith('filesystem.stat', [PATH]);
    expect(call).toHaveBeenCalledWith('auth.generate_token', [300, {}, false, true]);
    expect(trackJob).toHaveBeenCalledWith(41);
    // The temporary download is gone once the transfer ends.
    expect(readdirSync(tmp)).toEqual([]);
    expect(transfers.list()).toEqual([status]);
  });

  it('writes nothing where the SHA-256 does not match', async () => {
    const { client, call } = fakeClient();
    const transfers = transfererFor(client);
    const wrong = '0'.repeat(64);
    const status = await ended(transfers, transfers.start({ url: `http://${host}/debian.iso`, path: PATH, sha256: wrong, maxBytes: null }).id);
    expect(status).toMatchObject({ phase: 'FAILED', failure: 'CHECKSUM_MISMATCH', sha256: SUM, expectedSha256: wrong });
    expect(status.error).toContain('nothing was written to the system');
    expect(uploads).toEqual([]);
    expect(call).not.toHaveBeenCalledWith('auth.generate_token', expect.anything());
    expect(readdirSync(tmp)).toEqual([]);
  });

  it('uploads without a check where no SHA-256 was asked for', async () => {
    const transfers = transfererFor(fakeClient().client);
    const status = await ended(transfers, transfers.start({ url: `http://${host}/unsized.iso`, path: PATH, sha256: null, maxBytes: null }).id);
    expect(status).toMatchObject({ phase: 'SUCCEEDED', totalBytes: null, sha256: SUM, expectedSha256: null });
  });

  it.each([
    ['/missing.iso', 'The URL answered HTTP 404'],
    ['/short.iso', 'The download'],
  ])('fails the download of %s, writing nothing', async (path, message) => {
    const transfers = transfererFor(fakeClient().client);
    const status = await ended(transfers, transfers.start({ url: `http://${host}${path}`, path: PATH, sha256: null, maxBytes: null }).id);
    expect(status).toMatchObject({ phase: 'FAILED', failure: 'DOWNLOAD', sha256: null });
    expect(status.error).toContain(message);
    expect(uploads).toEqual([]);
    expect(readdirSync(tmp)).toEqual([]);
  });

  it('fails a download that cannot start', async () => {
    const transfers = transfererFor(fakeClient().client);
    const status = await ended(transfers, transfers.start({ url: `http://127.0.0.1:${deadPort}/x.iso`, path: PATH, sha256: null, maxBytes: null }).id);
    expect(status).toMatchObject({ failure: 'DOWNLOAD', error: 'The download could not start (ECONNREFUSED)' });
  });

  it('writes nothing where something appeared at the path while downloading', async () => {
    const transfers = transfererFor(fakeClient({ stat: () => of({ type: 'FILE' }) }).client);
    const status = await ended(transfers, transfers.start({ url: `http://${host}/debian.iso`, path: PATH, sha256: null, maxBytes: null }).id);
    expect(status).toMatchObject({ phase: 'FAILED', failure: 'DESTINATION_EXISTS' });
    expect(uploads).toEqual([]);
  });

  it('writes nothing where the path cannot be read before the upload', async () => {
    const stat = () => throwError(() => ({ reason: 'permission denied' }));
    const transfers = transfererFor(fakeClient({ stat }).client);
    const status = await ended(transfers, transfers.start({ url: `http://${host}/debian.iso`, path: PATH, sha256: null, maxBytes: null }).id);
    expect(status).toMatchObject({ failure: 'UPLOAD' });
    expect(status.error).toBe(
      `"${PATH}" could not be read just before the upload (permission denied), so nothing was written to the system`,
    );
    expect(uploads).toEqual([]);
  });

  it.each([
    ['a disconnected system', { hostname$: of(null) }, 'The system is not connected'],
    ['no token', { token: of('') }, 'The system gave no upload token'],
    ['a failed write job', { job: of({ id: 41, state: 'FAILED', error: 'No space left' }) }, 'ended FAILED: No space left'],
    ['an aborted write job', { job: of({ id: 41, state: 'ABORTED' }) }, "write job 41 ended ABORTED"],
  ])('fails the upload for %s', async (_name, options: ClientOptions, message) => {
    const transfers = transfererFor(fakeClient(options).client);
    const status = await ended(transfers, transfers.start({ url: `http://${host}/debian.iso`, path: PATH, sha256: null, maxBytes: null }).id);
    expect(status).toMatchObject({ phase: 'FAILED', failure: 'UPLOAD' });
    expect(status.error).toContain(message);
    expect(readdirSync(tmp)).toEqual([]);
  });

  it('fails the upload where the write job outlives its bound, naming it', async () => {
    const transfers = transfererFor(fakeClient({ job: NEVER }).client, { jobTimeoutMs: 50 });
    const status = await ended(transfers, transfers.start({ url: `http://${host}/debian.iso`, path: PATH, sha256: null, maxBytes: null }).id);
    expect(status).toMatchObject({ failure: 'UPLOAD', uploadJobId: 41 });
    expect(status.error).toContain("The system's write job 41 had not ended");
  });

  it.each([
    [{ status: 500, body: 'boom' }, 'The system answered the upload with HTTP 500'],
    [{ status: 200, body: '{"job": 1}' }, 'without a job id'],
    [{ status: 200, body: 'not json' }, 'without a job id'],
  ])('fails on an upload answered %j', async (answer, message) => {
    uploadAnswer = answer;
    const transfers = transfererFor(fakeClient().client);
    const status = await ended(transfers, transfers.start({ url: `http://${host}/debian.iso`, path: PATH, sha256: null, maxBytes: null }).id);
    expect(status).toMatchObject({ failure: 'UPLOAD', uploadJobId: null });
    expect(status.error).toContain(message);
  });

  it('never quotes the upload URL, which carries the token', async () => {
    const transfers = transfererFor(fakeClient({ hostname$: of(`127.0.0.1:${deadPort}`) }).client);
    const status = await ended(transfers, transfers.start({ url: `http://${host}/debian.iso`, path: PATH, sha256: null, maxBytes: null }).id);
    expect(status.error).toBe('The upload failed (ECONNREFUSED)');
  });

  it('refuses a second transfer to a path still being written, and allows one after it ended', async () => {
    const transfers = transfererFor(fakeClient({ job: NEVER }).client, { jobTimeoutMs: 50 });
    const first = transfers.start({ url: `http://${host}/debian.iso`, path: PATH, sha256: null, maxBytes: null });
    expect(() => transfers.start({ url: `http://${host}/debian.iso`, path: PATH, sha256: null, maxBytes: null })).toThrow(
      `Transfer "${first.id}" is already writing "${PATH}"`,
    );
    await ended(transfers, first.id);
    const second = transfers.start({ url: `http://${host}/debian.iso`, path: PATH, sha256: null, maxBytes: null });
    expect(second.id).not.toBe(first.id);
    await ended(transfers, second.id);
  });
});

describe('watch', () => {
  it('answers null for an id it never started', async () => {
    await expect(transfererFor(fakeClient().client).watch('nope', 10)).resolves.toBeNull();
  });

  it('answers the status as it stands once the wait runs out', async () => {
    const transfers = transfererFor(fakeClient({ job: NEVER }).client, { jobTimeoutMs: 300 });
    const started = transfers.start({ url: `http://${host}/debian.iso`, path: PATH, sha256: null, maxBytes: null });
    const status = await transfers.watch(started.id, 20);
    expect(status?.endedAt).toBeNull();
    expect(status?.phase).toMatch(/DOWNLOADING|UPLOADING/);
    await ended(transfers, started.id);
  });

  it('hands out copies that later progress does not change', async () => {
    const transfers = transfererFor(fakeClient().client);
    const started = transfers.start({ url: `http://${host}/debian.iso`, path: PATH, sha256: null, maxBytes: null });
    await ended(transfers, started.id);
    expect(started.phase).toBe('DOWNLOADING');
  });
});
