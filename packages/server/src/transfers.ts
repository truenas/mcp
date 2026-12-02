/**
 * The file transferer the server gives every system it connects, so
 * `iso_download` can put an installer image onto it.
 *
 * No method on the supported API fetches a URL onto the system, so the file is
 * downloaded here into a private temporary directory, hashed as it arrives, and
 * uploaded only once it is whole and any SHA-256 asked for matches. The upload
 * is `filesystem.put` through the middleware's `/_upload` endpoint, a form of
 * `data` (the method and params as JSON) and `file`, authorised by a
 * single-use token from `auth.generate_token` in its `auth_token` query
 * parameter: read from the TrueNAS web UI and middleware, (unconfirmed) on a
 * live system. The token is never logged or quoted.
 *
 * Both legs use the global `fetch`, so a system's pin covers the upload, and
 * `allowSelfSigned`, which turns verification off for the whole process, also
 * covers the download. A download fails on a stall, an overall deadline, or
 * more bytes than the request allows, and the upload on a deadline of its own.
 * A temporary file is removed when its transfer ends, and any left are removed
 * when the process exits.
 */

import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, openAsBlob, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import type {
  FileTransferer,
  FileTransfererFactory,
  FileTransferFailure,
  FileTransferRequest,
  FileTransferStatus,
} from '@truenas/mcp-base';
import { firstValueFrom, lastValueFrom, takeUntil, tap, timer } from 'rxjs';
import { connectedOrigin } from '@/content';

type SystemClient = Parameters<FileTransfererFactory>[1];

export interface TransferOptions {
  /** Where the temporary downloads go; the OS's temporary directory by default. */
  tmpDir?: string;
  /** How long a download may go without a byte arriving before it fails. */
  stallTimeoutMs?: number;
  /** How long a whole download may take. */
  downloadTimeoutMs?: number;
  /** How long sending the file to the system may take. */
  uploadTimeoutMs?: number;
  /** How long the system's write job may run on after the upload before the transfer fails. */
  jobTimeoutMs?: number;
}

const STALL_TIMEOUT_MS = 60_000;

const DOWNLOAD_TIMEOUT_MS = 2 * 60 * 60_000;

const UPLOAD_TIMEOUT_MS = 2 * 60 * 60_000;

const JOB_TIMEOUT_MS = 10 * 60_000;

/** Used at once, and single-use; the lifetime only bounds a token the upload never spent. */
const UPLOAD_TOKEN_TTL_SECONDS = 300;

/** A {@link FileTransfererFactory} giving each system its own transfers. */
export function fileTransfererFactory(options: TransferOptions = {}): FileTransfererFactory {
  const settings = {
    tmpDir: options.tmpDir ?? tmpdir(),
    stallTimeoutMs: options.stallTimeoutMs ?? STALL_TIMEOUT_MS,
    downloadTimeoutMs: options.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS,
    uploadTimeoutMs: options.uploadTimeoutMs ?? UPLOAD_TIMEOUT_MS,
    jobTimeoutMs: options.jobTimeoutMs ?? JOB_TIMEOUT_MS,
  };
  return (_target, client) => new Transfers(client, settings);
}

/** Temporary directories of transfers under way, removed at exit if still there. */
const liveDirs = new Set<string>();

let exitHookInstalled = false;

function trackDir(dir: string): void {
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once('exit', () => {
      for (const left of liveDirs) rmSync(left, { recursive: true, force: true });
    });
  }
  liveDirs.add(dir);
}

interface Entry {
  status: FileTransferStatus;
  ended: Promise<void>;
}

class Transfers implements FileTransferer {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly client: SystemClient,
    private readonly settings: Required<TransferOptions>,
  ) {}

  start(request: FileTransferRequest): FileTransferStatus {
    for (const entry of this.entries.values()) {
      if (entry.status.path === request.path && entry.status.endedAt === null) {
        throw new Error(`Transfer "${entry.status.id}" is already writing "${request.path}"`);
      }
    }
    const status: FileTransferStatus = {
      id: randomUUID(),
      url: request.url,
      path: request.path,
      phase: 'DOWNLOADING',
      failure: null,
      error: null,
      totalBytes: null,
      downloadedBytes: 0,
      sha256: null,
      expectedSha256: request.sha256,
      uploadJobId: null,
      startedAt: Date.now(),
      endedAt: null,
    };
    this.entries.set(status.id, { status, ended: this.run(status, request) });
    return { ...status };
  }

  list(): FileTransferStatus[] {
    return [...this.entries.values()].map((entry) => ({ ...entry.status }));
  }

  async watch(id: string, waitMs: number): Promise<FileTransferStatus | null> {
    const entry = this.entries.get(id);
    if (entry === undefined) return null;
    let bound: NodeJS.Timeout | undefined;
    await Promise.race([
      entry.ended,
      new Promise<void>((resolve) => {
        bound = setTimeout(resolve, waitMs);
      }),
    ]);
    clearTimeout(bound);
    return { ...entry.status };
  }

  /** Never rejects: every failure ends the status. */
  private async run(status: FileTransferStatus, request: FileTransferRequest): Promise<void> {
    let dir: string | null = null;
    try {
      dir = await mkdtemp(join(this.settings.tmpDir, 'truenas-mcp-transfer-'));
      trackDir(dir);
      const file = join(dir, 'download');
      status.sha256 = await download(request, file, status, this.settings);
      if (request.sha256 !== null && status.sha256 !== request.sha256) {
        fail(
          status,
          'CHECKSUM_MISMATCH',
          `The download's SHA-256 is ${status.sha256}, not the ${request.sha256} asked for; nothing was written to ` +
            'the system',
        );
        return;
      }
      status.phase = 'UPLOADING';
      if (await this.exists(request.path)) {
        fail(
          status,
          'DESTINATION_EXISTS',
          `Something appeared at "${request.path}" while the file was downloading; nothing was written to the system`,
        );
        return;
      }
      await this.upload(file, status);
    } catch (error) {
      const stage: FileTransferFailure = status.phase === 'DOWNLOADING' ? 'DOWNLOAD' : 'UPLOAD';
      fail(status, stage, error instanceof Error ? error.message : String(error));
    } finally {
      if (dir !== null) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        liveDirs.delete(dir);
      }
    }
  }

  /** Whether anything is at `path`; a stat that fails other than as absent throws. */
  private async exists(path: string): Promise<boolean> {
    try {
      await firstValueFrom(this.client.api.call('filesystem.stat', [path]));
      return true;
    } catch (error) {
      if ((error as { errname?: unknown } | null)?.errname === 'ENOENT') return false;
      throw new Error(
        `"${path}" could not be read just before the upload (${reasonOf(error)}), so nothing was written to the system`,
      );
    }
  }

  private async upload(file: string, status: FileTransferStatus): Promise<void> {
    const origin = await connectedOrigin(this.client);
    if (origin === null) throw new Error('The system is not connected, so nothing was written to it');
    const token: unknown = await firstValueFrom(
      this.client.api.call('auth.generate_token', [UPLOAD_TOKEN_TTL_SECONDS, {}, false, true]),
    );
    if (typeof token !== 'string' || token === '') {
      throw new Error('The system gave no upload token, so nothing was written to it');
    }
    const form = new FormData();
    form.append('data', JSON.stringify({ method: 'filesystem.put', params: [status.path, { append: false }] }));
    form.append('file', await openAsBlob(file), basename(status.path));
    const limit = this.settings.uploadTimeoutMs;
    let response: Response;
    try {
      response = await fetch(`${origin}/_upload?auth_token=${encodeURIComponent(token)}`, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(limit),
      });
    } catch (error) {
      // Only a code: a message could name the URL, which carries the token.
      const why = isTimeout(error) ? `it ran past ${seconds(limit)} seconds` : codeOf(error);
      throw new Error(`The upload failed (${why ?? 'the request did not complete'})`);
    }
    if (!response.ok) {
      await discard(response);
      throw new Error(`The system answered the upload with HTTP ${response.status}`);
    }
    // A timeout reading the answer reads as no job id.
    const answer: unknown = await response.json().catch(() => null);
    const jobId = (answer as { job_id?: unknown } | null)?.job_id;
    if (typeof jobId !== 'number') {
      throw new Error('The system answered the upload without a job id, so whether the file was written is not known');
    }
    status.uploadJobId = jobId;
    await this.awaitJob(jobId, status);
  }

  private async awaitJob(jobId: number, status: FileTransferStatus): Promise<void> {
    let completed = false;
    const last = await lastValueFrom(
      this.client.api.trackJob(jobId).pipe(
        tap({
          complete: () => {
            completed = true;
          },
        }),
        takeUntil(timer(this.settings.jobTimeoutMs)),
      ),
      { defaultValue: null },
    );
    if (!completed || last === null) {
      throw new Error(
        `The system's write job ${jobId} had not ended ${seconds(this.settings.jobTimeoutMs)} seconds ` +
          'after the upload; `tasks_recent_runs` follows it',
      );
    }
    const state = String(last.state);
    if (state !== 'SUCCESS') {
      const why = typeof last.error === 'string' && last.error !== '' ? `: ${last.error}` : '';
      throw new Error(`The system's write job ${jobId} ended ${state}${why}`);
    }
    status.phase = 'SUCCEEDED';
    status.endedAt = Date.now();
  }
}

type DownloadLimits = Pick<Required<TransferOptions>, 'stallTimeoutMs' | 'downloadTimeoutMs'>;

/**
 * Downloads the request's URL to `file`, counting into `status`; answers the
 * SHA-256 of every byte. A stall, the overall deadline, or more bytes than
 * `maxBytes` declared or arriving fails it before anything reaches the system.
 */
async function download(
  request: FileTransferRequest,
  file: string,
  status: FileTransferStatus,
  limits: DownloadLimits,
): Promise<string> {
  const stall = abortAfter(limits.stallTimeoutMs, `nothing arrived for ${seconds(limits.stallTimeoutMs)} seconds`);
  const deadline = abortAfter(limits.downloadTimeoutMs, `it ran past ${seconds(limits.downloadTimeoutMs)} seconds`);
  try {
    const signal = AbortSignal.any([stall.signal, deadline.signal]);
    return await downloadUntil(request, file, status, { signal, progressed: stall.restart });
  } finally {
    stall.clear();
    deadline.clear();
  }
}

interface DownloadControl {
  signal: AbortSignal;
  /** Called on every chunk that arrives. */
  progressed: () => void;
}

async function downloadUntil(
  request: FileTransferRequest,
  file: string,
  status: FileTransferStatus,
  control: DownloadControl,
): Promise<string> {
  let response: Response;
  try {
    response = await fetch(request.url, { redirect: 'follow', signal: control.signal });
  } catch (error) {
    throw new Error(`The download could not start (${reasonOf(error)})`);
  }
  if (!response.ok || response.body === null) {
    await discard(response);
    throw new Error(`The URL answered HTTP ${response.status}`);
  }
  status.totalBytes = declaredLength(response);
  const { maxBytes } = request;
  if (maxBytes !== null && status.totalBytes !== null && status.totalBytes > maxBytes) {
    await discard(response);
    throw new Error(
      `The URL declares ${status.totalBytes} bytes, more than the ${maxBytes} available where the file goes`,
    );
  }
  const hash = createHash('sha256');
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      control.progressed();
      hash.update(chunk);
      status.downloadedBytes += chunk.length;
      if (maxBytes !== null && status.downloadedBytes > maxBytes) {
        callback(new Error(`more than the ${maxBytes} bytes available where the file goes arrived`));
        return;
      }
      callback(null, chunk);
    },
  });
  try {
    await pipeline(
      Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>),
      counter,
      createWriteStream(file, { flags: 'wx', mode: 0o600 }),
    );
  } catch (error) {
    throw new Error(`The download stopped after ${status.downloadedBytes} bytes (${reasonOf(error)})`);
  }
  if (status.totalBytes !== null && status.downloadedBytes !== status.totalBytes) {
    throw new Error(`The download ended after ${status.downloadedBytes} of the ${status.totalBytes} bytes declared`);
  }
  return hash.digest('hex');
}

/** An abort with `why` as its reason, `ms` after it was made or last restarted. It holds the process open for nothing. */
function abortAfter(ms: number, why: string) {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const restart = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new Error(why)), ms).unref();
  };
  restart();
  return { signal: controller.signal, restart, clear: () => clearTimeout(timer) };
}

function seconds(ms: number): number {
  return Math.round(ms / 1000);
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError';
}

function fail(status: FileTransferStatus, failure: FileTransferFailure, error: string): void {
  status.phase = 'FAILED';
  status.failure = failure;
  status.error = error;
  status.endedAt = Date.now();
}

/**
 * The body's length as declared, or null. A compressed body is decoded by
 * `fetch`, so its declared length is not the length that arrives.
 */
function declaredLength(response: Response): number | null {
  const encoding = response.headers.get('content-encoding');
  if (encoding !== null && encoding !== 'identity') return null;
  const declared = Number(response.headers.get('content-length') ?? Number.NaN);
  return Number.isSafeInteger(declared) && declared >= 0 ? declared : null;
}

/** An unread body holds the connection open. */
async function discard(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // A failed cancel must not replace the reason.
  }
}

/** The network code on the cause; a connection tried over several addresses fails with an AggregateError. */
function codeOf(error: unknown): string | null {
  const cause = (error as { cause?: unknown } | null)?.cause;
  const first: unknown = cause instanceof AggregateError ? cause.errors[0] : undefined;
  for (const candidate of [cause, first]) {
    const code = (candidate as { code?: unknown } | null | undefined)?.code;
    if (typeof code === 'string') return code;
  }
  return null;
}

/** Why a request failed: the network code under `fetch`'s "fetch failed", or the error's own words. */
function reasonOf(error: unknown): string {
  const code = codeOf(error);
  if (code !== null) return code;
  const carrier = (typeof error === 'object' && error !== null ? error : {}) as Record<string, unknown>;
  for (const words of [carrier['reason'], carrier['message']]) {
    if (typeof words === 'string' && words !== '') return words;
  }
  return String(error);
}
