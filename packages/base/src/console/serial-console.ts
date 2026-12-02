import type { TrueNasApiClient } from '@truenas/api-client';
import { firstValueFrom } from 'rxjs';
import type { ApiSurface } from '@/catalog/tool';
import { SHELL_TOKEN_PARAMS } from '@/console/shell-token';
import { toSystemError } from '@/execution/fanout';
import type {
  ConsoleCapture,
  ConsoleSession,
  ConsoleSocket,
  ConsoleSocketOpener,
  VmConsoleAttacher,
} from '@/interfaces';

/**
 * A VM's serial console over the middleware's `/websocket/shell/` endpoint,
 * the one the web UI attaches through: a one-shot token from
 * `auth.generate_token`, sent as `{token, options: {vm_id}}` in the first
 * frame, then the console's output as binary frames. Input goes back as binary
 * frames: the middleware writes each frame's data to the console's terminal as
 * bytes, and a text frame ends the console. An injected
 * {@link ConsoleSocketOpener} opens the socket.
 *
 * AN ATTACH MUST HOLD BEFORE IT IS HANDED OVER: the console client can answer,
 * then end at once while an earlier session holds the console, losing input.
 * One that ends within `settleMs` is attached again, {@link ATTACH_ATTEMPTS} in all.
 *
 * THE BOUND IS ENFORCED HERE. At most `maxBytes` are kept per collect; a
 * console sending more can only make the capture `truncated`.
 *
 * THE TOKEN NEVER LEAVES THIS FILE. It is in no URL, no error message and no
 * `cause`, and any text the system sends back is scrubbed of it before it is
 * quoted, since error messages reach the tool result and the audit trail.
 */

/** Why an attach, or a send, failed. */
export type SerialConsoleFailure =
  /** `auth.generate_token` failed or answered no token. */
  | 'TOKEN'
  /** The system answered the attach with a failure. */
  | 'REFUSED'
  /** The socket closed before the console attached, or before a send. */
  | 'CLOSED'
  /** Nothing attached within the attach timeout. */
  | 'TIMEOUT'
  /** Every attach ended before it had held for the settle time. */
  | 'ENDED'
  /** The socket could not be opened or failed before attaching. */
  | 'TRANSPORT';

/** A console that could not be attached or sent to. Names the VM id; never the token. */
export class SerialConsoleError extends Error {
  constructor(
    readonly reason: SerialConsoleFailure,
    readonly vmId: number,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'SerialConsoleError';
  }
}

export interface ShellConsoleOptions {
  client: TrueNasApiClient<ApiSurface>;
  /**
   * Origin of the host the client is connected to, e.g. `https://nas.local`;
   * the socket goes to the same host over `ws:` or `wss:`. A token is only
   * good on the host that minted it.
   */
  baseUrl: string;
  open: ConsoleSocketOpener;
  /** How long an attach may take before it fails, default 10 s. */
  attachTimeoutMs?: number;
  /** How long an attach must stay up before it is handed over, default 3 s; 0 hands it over at once. */
  settleMs?: number;
}

const DEFAULT_ATTACH_TIMEOUT_MS = 10_000;
/**
 * Longer than the middleware takes to show a console has ended: it stops the
 * previous session's console client with a 2 s timeout, and notices a client
 * that died silently only on a 1 s poll.
 */
const DEFAULT_SETTLE_MS = 3_000;
/** How many attaches are tried before one that keeps ending is reported. */
export const ATTACH_ATTEMPTS = 4;
/** The pause between an attach that ended and the next. */
const REATTACH_DELAY_MS = 1_000;
/** The most of the system's last output an `ENDED` error quotes. */
const LAST_WORDS_CHARS = 200;

/** A {@link VmConsoleAttacher} for one system. */
export function createShellConsole(options: ShellConsoleOptions): VmConsoleAttacher {
  const { client, open, attachTimeoutMs = DEFAULT_ATTACH_TIMEOUT_MS, settleMs = DEFAULT_SETTLE_MS } = options;
  // Built at construction, so a bad base URL fails before any token is minted.
  const url = shellUrl(options.baseUrl);
  return {
    async attach(vmId, maxBytes) {
      if (!Number.isInteger(maxBytes) || maxBytes < 1) {
        throw new RangeError(`maxBytes must be a positive integer, got ${String(maxBytes)}`);
      }
      let lastWords = '';
      for (let attempt = 1; attempt <= ATTACH_ATTEMPTS; attempt++) {
        if (attempt > 1) await delay(REATTACH_DELAY_MS);
        const token = await mintToken(client, vmId);
        const attached = await attachSocket({ url, open, vmId, token, maxBytes, attachTimeoutMs });
        const ended = await attached.endedWithin(settleMs);
        if (ended === null) return attached.session;
        attached.session.close();
        lastWords = ended;
      }
      throw new SerialConsoleError(
        'ENDED',
        vmId,
        `The console of VM ${vmId} ended within ${settleMs} ms of attaching, each of ${ATTACH_ATTEMPTS} times, ` +
          `so nothing was sent to it; the system's last output: ${JSON.stringify(lastWords)}`,
      );
    },
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Output as one line to quote: scrubbed, control characters as spaces, trimmed and capped. */
function lastWordsOf(bytes: Uint8Array, scrub: (text: string) => string): string {
  // eslint-disable-next-line no-control-regex -- the control characters are what is replaced
  const line = scrub(new TextDecoder().decode(bytes)).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
  return line.length > LAST_WORDS_CHARS ? `${line.slice(0, LAST_WORDS_CHARS)}…` : line;
}

/** `https://host` → `wss://host/websocket/shell/`; `http:` → `ws:`. */
function shellUrl(baseUrl: string): string {
  const url = new URL('/websocket/shell/', baseUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

async function mintToken(client: TrueNasApiClient<ApiSurface>, vmId: number): Promise<string> {
  let answer: unknown;
  try {
    answer = await firstValueFrom(
      client.api.call('auth.generate_token', SHELL_TOKEN_PARAMS),
    );
  } catch (error) {
    throw new SerialConsoleError(
      'TOKEN',
      vmId,
      `Could not get a token to attach to the console of VM ${vmId}: ${toSystemError(error).message}`,
      { cause: error },
    );
  }
  if (typeof answer !== 'string' || answer.length === 0) {
    throw new SerialConsoleError(
      'TOKEN',
      vmId,
      `The system answered no token to attach to the console of VM ${vmId} with`,
    );
  }
  return answer;
}

interface AttachRequest {
  url: string;
  open: ConsoleSocketOpener;
  vmId: number;
  token: string;
  maxBytes: number;
  attachTimeoutMs: number;
}

interface Attached {
  session: ConsoleSession;
  /**
   * Waits up to `ms` for the console to end. Null where it is still up;
   * otherwise what it printed, scrubbed and cut to one line.
   */
  endedWithin(ms: number): Promise<string | null>;
}

/** Opens the socket, authenticates, and resolves once the console has attached. */
function attachSocket(request: AttachRequest): Promise<Attached> {
  const { vmId, token } = request;
  const buffer = new CaptureBuffer(request.maxBytes);
  const scrub = (text: string): string => text.split(token).join('[token]');

  return new Promise((resolve, reject) => {
    let attached = false;
    let settled = false;
    // Both are set before any handler can run: none is called before `open`
    // returns, and the timer starts only once it has.
    let socket: ConsoleSocket;
    const fail = (reason: SerialConsoleFailure, message: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.close();
      reject(new SerialConsoleError(reason, vmId, message));
    };
    const attach = (): void => {
      if (settled) return;
      attached = true;
      settled = true;
      clearTimeout(timer);
      resolve({
        session: sessionOver(socket, buffer, vmId),
        // Scrubbed before it is cut, so no part of the token survives the cut.
        endedWithin: async (ms) => ((await buffer.endsWithin(ms)) ? lastWordsOf(buffer.peek(), scrub) : null),
      });
    };

    try {
      socket = openSocket();
    } catch {
      // Not quoted, for the reason `onError` gives.
      settled = true;
      reject(new SerialConsoleError('TRANSPORT', vmId, `The console socket for VM ${vmId} could not be opened`));
      return;
    }
    const timer = setTimeout(
      () =>
        fail(
          'TIMEOUT',
          `The console of VM ${vmId} did not attach within ${request.attachTimeoutMs / 1000} seconds`,
        ),
      request.attachTimeoutMs,
    );

    function openSocket(): ConsoleSocket {
      return request.open(request.url, {
        onOpen: () => {
          socket.send(JSON.stringify({ token, options: { vm_id: vmId } }));
        },
        onMessage: (data) => {
          const control = typeof data === 'string' ? controlMessage(data) : null;
          if (control?.msg === 'connected') return attach();
          if (control?.msg === 'failed') {
            return fail(
              'REFUSED',
              `The system refused to attach to the console of VM ${vmId}: ${scrub(control.reason)}`,
            );
          }
          if (control !== null) return;
          buffer.push(typeof data === 'string' ? new TextEncoder().encode(data) : data);
          // Output before a `connected` frame still means the console is attached.
          attach();
        },
        onClose: () => {
          buffer.end();
          if (!attached) {
            fail('CLOSED', `The system closed the console of VM ${vmId} before it attached`);
          }
        },
        onError: () => {
          // Not quoted: a socket error can name the URL and carries nothing the
          // caller can act on beyond the fact of it.
          if (!attached) {
            fail('TRANSPORT', `The console socket for VM ${vmId} failed before it attached`);
          }
        },
      });
    }
  });
}

interface ControlMessage {
  msg: string;
  reason: string;
}

/**
 * A text frame that is the shell endpoint's own JSON (`connected`, `failed`),
 * or null where it is console output. `failed` carries `error.reason` or
 * `error.error`; either may be absent.
 */
function controlMessage(text: string): ControlMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record['msg'] !== 'connected' && record['msg'] !== 'failed') return null;
  const error = record['error'];
  const detail =
    typeof error === 'object' && error !== null
      ? ((error as Record<string, unknown>)['reason'] ?? (error as Record<string, unknown>)['error'])
      : error;
  return {
    msg: record['msg'],
    reason: typeof detail === 'string' || typeof detail === 'number' ? String(detail) : 'no reason given',
  };
}

function sessionOver(socket: ConsoleSocket, buffer: CaptureBuffer, vmId: number): ConsoleSession {
  return {
    collect: (waitMs) => buffer.collect(waitMs),
    send: (input) => {
      const closed = (): SerialConsoleError =>
        new SerialConsoleError('CLOSED', vmId, `The console of VM ${vmId} has closed, so nothing was sent to it`);
      if (buffer.hasEnded) throw closed();
      try {
        socket.send(new TextEncoder().encode(input));
      } catch {
        // A socket already closing refuses the frame; not quoted, for the reason `onError` gives.
        throw closed();
      }
    },
    close: () => socket.close(),
  };
}

/** Resolves after `ms`, or sooner when the `done` handed to `arm` is called. */
function wait(ms: number, arm: (done: () => void) => void): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      resolve();
    }
    arm(done);
  });
}

/**
 * The bytes a console sent since the last collect, never more than `maxBytes`:
 * a byte past the bound is dropped as it arrives, so memory follows the bound
 * and not the console.
 */
class CaptureBuffer {
  private chunks: Uint8Array[] = [];
  private kept = 0;
  private ended = false;
  private wake: (() => void) | null = null;
  private wakeOnEnd: (() => void) | null = null;

  constructor(private readonly maxBytes: number) {}

  get hasEnded(): boolean {
    return this.ended;
  }

  push(chunk: Uint8Array): void {
    if (this.ended || chunk.length === 0) return;
    const room = this.maxBytes - this.kept;
    if (room <= 0) return;
    const taken = chunk.length > room ? chunk.slice(0, room) : chunk;
    this.chunks.push(taken);
    this.kept += taken.length;
    if (this.kept >= this.maxBytes) this.wake?.();
  }

  end(): void {
    this.ended = true;
    this.wake?.();
    this.wakeOnEnd?.();
  }

  async collect(waitMs: number): Promise<ConsoleCapture> {
    if (this.kept < this.maxBytes && !this.ended) {
      await wait(waitMs, (done) => (this.wake = done));
      this.wake = null;
    }
    return this.drain();
  }

  /** Whether the console ends within `waitMs`; keeps what arrives for the next collect. */
  async endsWithin(waitMs: number): Promise<boolean> {
    if (waitMs > 0 && !this.ended) {
      await wait(waitMs, (done) => (this.wakeOnEnd = done));
      this.wakeOnEnd = null;
    }
    return this.ended;
  }

  /** What is kept so far, left in place. */
  peek(): Uint8Array {
    const bytes = new Uint8Array(this.kept);
    let at = 0;
    for (const chunk of this.chunks) {
      bytes.set(chunk, at);
      at += chunk.length;
    }
    return bytes;
  }

  private drain(): ConsoleCapture {
    const bytes = this.peek();
    const capture = { bytes, truncated: this.kept >= this.maxBytes, ended: this.ended };
    this.chunks = [];
    this.kept = 0;
    return capture;
  }
}
