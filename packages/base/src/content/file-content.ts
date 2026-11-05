import type { TrueNasApiClient } from '@truenas/api-client';
import { firstValueFrom } from 'rxjs';
import type { ApiSurface } from '@/catalog/tool';
import { toSystemError } from '@/execution/fanout';
import type {
  ContentFetchResponse,
  ContentFetcher,
  FileContentReader,
  FileTail,
} from '@/interfaces';

/**
 * Bounded file content over `core.download`: it mints a one-shot download URL
 * for `filesystem.get`, and an injected {@link ContentFetcher} GETs it.
 *
 * THE BOUND IS ENFORCED HERE, NOT ASKED FOR. `filesystem.get` takes no offset
 * or line count, so the whole file is on offer; at most `maxBytes` are kept and
 * the read stops there. A server sending more can only make the result
 * `truncated`, never larger.
 *
 * THE URL NEVER LEAVES THIS FILE. It carries a single-use auth token, and an
 * error message reaches both the tool result and the audit trail, so no
 * message thrown from here quotes it; only the path the caller supplied.
 */

/** Why a read failed. */
export type FileContentFailure =
  /** `filesystem.stat` reported the path absent. */
  | 'NOT_FOUND'
  /** The path is a directory. */
  | 'NOT_A_FILE'
  /** `filesystem.stat` failed for some other reason — permission, or the call itself. */
  | 'UNREADABLE'
  /** The download did not happen, or did not complete. */
  | 'TRANSPORT';

/**
 * A file that could not be read. Always names the path; never the download URL
 * (see the file header).
 */
export class FileContentError extends Error {
  constructor(
    readonly reason: FileContentFailure,
    readonly path: string,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'FileContentError';
  }
}

export interface DownloadContentReaderOptions {
  client: TrueNasApiClient<ApiSurface>;
  /**
   * Origin the minted download URL is resolved against, e.g. `https://nas.local`.
   * Must name the host the client actually connected to
   * (`client.connection.hostname$`), not the first configured hostname: a
   * download fetched from a host that did not mint the token fails.
   */
  baseUrl: string;
  fetch: ContentFetcher;
  /**
   * Ceiling on the bytes any one read may keep, default 256 KiB. The seam owns
   * it because a line has no length limit, so a line bound alone bounds nothing.
   */
  maxBytes?: number;
}

const DEFAULT_MAX_BYTES = 256 * 1024;

const NO_BYTES = new Uint8Array(0);

/** The window of bytes a bounded read kept, and whether the ceiling ended it. */
interface ByteWindow {
  bytes: Uint8Array;
  stoppedAtBound: boolean;
}

/** A {@link FileContentReader} for one system. */
export function createDownloadContentReader(
  options: DownloadContentReaderOptions,
): FileContentReader {
  const { client, fetch, maxBytes = DEFAULT_MAX_BYTES } = options;
  if (!Number.isInteger(maxBytes) || maxBytes < 1) {
    throw new RangeError(`maxBytes must be a positive integer, got ${String(maxBytes)}`);
  }
  // Parsed at construction, so a bad base URL fails at registration.
  const base = new URL(options.baseUrl);

  return {
    async readTail(path: string, maxLines: number): Promise<FileTail> {
      if (!Number.isInteger(maxLines) || maxLines < 1) {
        throw new RangeError(`maxLines must be a positive integer, got ${String(maxLines)}`);
      }

      const stat = await statPath(client, path);
      if (stat.type === 'DIRECTORY') {
        throw new FileContentError('NOT_A_FILE', path, `"${path}" is a directory, not a file`);
      }
      // A `NaN` size would make `skip` NaN and quietly read from the front.
      if (!Number.isFinite(stat.size) || stat.size < 0) {
        throw new FileContentError(
          'UNREADABLE',
          path,
          `The system reported no usable size for "${path}"`,
        );
      }
      // A size of zero is downloaded too: every file under `/proc` and `/sys`
      // reports size 0 and still has content.
      const url = await mintDownloadUrl(client, base, path);
      // The window is the last `maxBytes` by the size just read. A file that
      // grew since, or whose size is understated, fills the window before the
      // body ends: older lines, marked `truncated` by `stoppedAtBound`.
      const skip = Math.max(0, stat.size - maxBytes);
      const window = await readWindow(fetch, url, path, skip, maxBytes);
      return toTail(path, window, skip > 0, maxLines);
    },
  };
}

/** `filesystem.stat`, with a failure that names the path either way. */
async function statPath(client: TrueNasApiClient<ApiSurface>, path: string) {
  try {
    return await firstValueFrom(client.api.call('filesystem.stat', [path]));
  } catch (error) {
    // NOT_FOUND only on an `errname` of ENOENT, never guessed from a message.
    const { message, errname } = toSystemError(error);
    const reason: FileContentFailure = errname === 'ENOENT' ? 'NOT_FOUND' : 'UNREADABLE';
    throw new FileContentError(reason, path, `Could not read "${path}": ${message}`, {
      cause: error,
    });
  }
}

/** Asks the system for a download URL and resolves it against `base`. */
async function mintDownloadUrl(
  client: TrueNasApiClient<ApiSurface>,
  base: URL,
  path: string,
): Promise<string> {
  let answer: unknown[];
  try {
    answer = await firstValueFrom(
      // The filename only names the attachment; the basename makes the job recognisable.
      client.api.call('core.download', [
        'filesystem.get',
        [path],
        path.slice(path.lastIndexOf('/') + 1),
      ]),
    );
  } catch (error) {
    throw new FileContentError(
      'TRANSPORT',
      path,
      `Could not start a download of "${path}": ${toSystemError(error).message}`,
      { cause: error },
    );
  }
  // `core.download` answers `[job_id, url]`; anything else is a TRANSPORT failure.
  const minted = Array.isArray(answer) ? answer[1] : undefined;
  if (typeof minted !== 'string' || minted.length === 0) {
    throw new FileContentError(
      'TRANSPORT',
      path,
      `The system did not return a download URL for "${path}"`,
    );
  }
  try {
    return new URL(minted, base).toString();
  } catch {
    // Not quoted: the URL carries a single-use auth token.
    throw new FileContentError(
      'TRANSPORT',
      path,
      `The system returned a download URL for "${path}" that could not be parsed`,
    );
  }
}

/**
 * Discards the first `skip` bytes of the body and keeps at most `maxBytes` of
 * what follows, stopping the read there, whatever the server sent.
 */
async function readWindow(
  fetch: ContentFetcher,
  url: string,
  path: string,
  skip: number,
  maxBytes: number,
): Promise<ByteWindow> {
  let response: ContentFetchResponse;
  try {
    response = await fetch(url);
  } catch (error) {
    // The fetch error's message is not quoted: fetch implementations name the
    // URL, which carries the token. It stays on `cause`, out of the audit trail.
    throw new FileContentError('TRANSPORT', path, `Downloading "${path}" failed`, {
      cause: error,
    });
  }
  if (response.status < 200 || response.status > 299) {
    throw new FileContentError(
      'TRANSPORT',
      path,
      `Downloading "${path}" failed with HTTP ${response.status}`,
    );
  }
  const body = response.body;
  if (body === null) {
    throw new FileContentError('TRANSPORT', path, `The download of "${path}" carried no body`);
  }

  const chunks: Uint8Array[] = [];
  let skipped = 0;
  let kept = 0;
  let stoppedAtBound = false;
  try {
    for (;;) {
      const { done, value } = await body.read();
      if (done) break;
      let chunk = value ?? NO_BYTES;
      if (skipped < skip) {
        const dropping = Math.min(skip - skipped, chunk.length);
        skipped += dropping;
        chunk = chunk.subarray(dropping);
      }
      // An empty subarray still holds its whole buffer alive; keeping them
      // would grow memory with the file rather than the bound.
      if (chunk.length === 0) continue;
      if (kept + chunk.length > maxBytes) {
        chunks.push(chunk.subarray(0, maxBytes - kept));
        kept = maxBytes;
        stoppedAtBound = true;
        break;
      }
      chunks.push(chunk);
      kept += chunk.length;
    }
  } catch (error) {
    // Not quoted, for the reason the fetch failure above gives.
    throw new FileContentError('TRANSPORT', path, `Reading the download of "${path}" failed`, {
      cause: error,
    });
  } finally {
    // A body left unread holds the connection open.
    try {
      // try/catch also swallows a cancel that throws rather than rejects.
      await body.cancel();
    } catch {
      // A failed cancel must not replace the reason we stopped reading.
    }
  }

  const bytes = new Uint8Array(kept);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return { bytes, stoppedAtBound };
}

/** The kept bytes as at most `maxLines` whole lines. */
function toTail(path: string, window: ByteWindow, partial: boolean, maxLines: number): FileTail {
  const candidates = new TextDecoder().decode(window.bytes).split('\n');
  // A trailing newline splits to a trailing empty element, not a line.
  if (candidates[candidates.length - 1] === '') {
    candidates.pop();
  } else if (window.stoppedAtBound) {
    // The ceiling cut the last line part-way.
    candidates.pop();
  }
  // A window that began mid-file begins mid-line; dropping its first element
  // can cost one whole line, but every line returned is whole.
  if (partial) {
    candidates.shift();
  }
  const lines = candidates.slice(-maxLines);
  return {
    path,
    lines,
    truncated: partial || window.stoppedAtBound || lines.length < candidates.length,
  };
}
