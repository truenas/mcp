/**
 * The whole environment boundary: the core makes no runtime assumptions (no
 * filesystem, no process, no DOM), and adapters provide these implementations.
 */

/** How a system is reached and authenticated. Produced by a {@link CredentialProvider}. */
export interface SystemSpec {
  /** Registry name for the system — what the LLM uses to address it. */
  name: string;
  /** Hostnames to connect to — primary first, then fallbacks. */
  hostnames: string[];
  /** Username the API key belongs to (user-scoped keys only). */
  username: string;
  apiKey: string;
  /** Optional stable UUID; defaults to the registry name. */
  uuid?: string;
}

/**
 * Source of system credentials. Standalone mode reads a local config file;
 * Connect mode reads the browser Keyring.
 */
export interface CredentialProvider {
  getSystems(): Promise<SystemSpec[]>;
}

/** Effective access level of a credential on one system, ordered weakest first. */
export enum Role {
  ReadOnly = 'read_only',
  Sharing = 'sharing',
  Full = 'full',
}

const roleRank: Record<Role, number> = {
  [Role.ReadOnly]: 0,
  [Role.Sharing]: 1,
  [Role.Full]: 2,
};

/** Whether a credential with role `have` may use a tool requiring role `need`. */
export function roleSatisfies(have: Role, need: Role): boolean {
  return roleRank[have] >= roleRank[need];
}

/**
 * Maps an authenticated session to a {@link Role} per system.
 *
 * The executor queries `roleFor` on every call. A role does not change
 * mid-session, so an implementation should resolve it once at connect time and
 * answer from cache rather than make per-call API round-trips.
 */
export interface RoleMapper {
  roleFor(systemName: string): Promise<Role>;
}

/** Every system is Full access. */
export const fullAccessRoleMapper: RoleMapper = {
  roleFor: () => Promise.resolve(Role.Full),
};

/**
 * One chunk-at-a-time reader over a response body: structurally what
 * `ReadableStream.getReader()` returns. Not an async iterable, because browsers
 * do not make `ReadableStream` async-iterable.
 */
export interface ContentByteReader {
  /**
   * The next chunk, or `{ done: true }` at the end of the body. A chunk handed
   * out belongs to the caller: the reader must not write into it again, because
   * the bytes are held as views.
   */
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  /** Releases the underlying resource; called when the byte bound stops a read part-way. */
  cancel(): Promise<unknown>;
}

/** What a {@link ContentFetcher} answers. */
export interface ContentFetchResponse {
  /** HTTP status. Anything outside 200–299 is a failure. */
  status: number;
  /** The body, or null where the response carried none. */
  body: ContentByteReader | null;
}

/**
 * Performs one HTTP GET and hands back the body as a stream.
 *
 * Injected rather than the global `fetch`, because TrueNAS appliances often
 * present self-signed certificates and TLS trust is the adapter's policy. The
 * URL carries a single-use download token in its query string: an
 * implementation must not log it.
 */
export type ContentFetcher = (url: string) => Promise<ContentFetchResponse>;

/** The last lines of one file on one system. */
export interface FileTail {
  /** The path that was read, echoed back. */
  path: string;
  /**
   * The lines, oldest first, at most `maxLines`. A failure to read throws.
   * Empty with `truncated` false is a file of no content; empty with
   * `truncated` true is a window that held no complete line.
   */
  lines: string[];
  /**
   * True when these lines are not the whole file: content was skipped before
   * them, the byte ceiling stopped the read, or the file held more lines than
   * `maxLines`.
   */
  truncated: boolean;
}

/**
 * Reads bounded file content from one system.
 *
 * A tool sees only this reader, never a hostname, download URL or credential,
 * so none can reach its arguments, which the audit trail records verbatim, or
 * its result, which reaches the model.
 */
export interface FileContentReader {
  /**
   * The last `maxLines` lines of `path`. Rejects with a `FileContentError`
   * naming the path when it cannot be read at all.
   *
   * "Last" is best effort, and `truncated` says so: it relies on the system's
   * reported file size, which is wrong for a file that grows between being
   * measured and fetched, and zero for every path under `/proc` and `/sys`.
   * Then the lines come from further forward in the file.
   */
  readTail(path: string, maxLines: number): Promise<FileTail>;
}

/** Where one {@link FileTransferer} transfer stands. */
export type FileTransferPhase = 'DOWNLOADING' | 'UPLOADING' | 'SUCCEEDED' | 'FAILED';

/** The stage that failed a transfer. */
export type FileTransferFailure =
  /** The download failed, did not complete, ran out of time or was too large. Nothing was written to the system. */
  | 'DOWNLOAD'
  /** The download's SHA-256 is not the one asked for. Nothing was written to the system. */
  | 'CHECKSUM_MISMATCH'
  /** Something existed at the destination just before the upload. Nothing was written. */
  | 'DESTINATION_EXISTS'
  /** Writing to the system failed, or how it ended could not be read. */
  | 'UPLOAD';

/**
 * One file to put onto a system from a URL. A path that holds anything is
 * refused just before the upload; the write itself cannot refuse to overwrite.
 */
export interface FileTransferRequest {
  url: string;
  /** The absolute path the file is written to on the system; it must not exist. */
  path: string;
  /** The SHA-256 the download must have, lower-case hex, or null to check none. */
  sha256: string | null;
  /** The most bytes the download may declare or bring, or null to bound it by none. */
  maxBytes: number | null;
}

/** One transfer as it stands. A copy: later progress does not change it. */
export interface FileTransferStatus {
  id: string;
  url: string;
  path: string;
  phase: FileTransferPhase;
  /** Set exactly when `phase` is `FAILED`. */
  failure: FileTransferFailure | null;
  error: string | null;
  /** The length the URL's response declared, or null where it declared none. */
  totalBytes: number | null;
  downloadedBytes: number;
  /** The SHA-256 of every byte downloaded, lower-case hex; null until the download completed. */
  sha256: string | null;
  expectedSha256: string | null;
  /** The system's job writing the file, once the upload named it. */
  uploadJobId: number | null;
  /** Milliseconds since epoch. */
  startedAt: number;
  /** Milliseconds since epoch; null while the transfer is under way. */
  endedAt: number | null;
}

/**
 * Puts files onto one system from URLs: the adapter downloads each one where
 * it runs, checks it, and only then writes it to the system. Transfers run in
 * the background and are kept for the life of the adapter, so a tool reports a
 * bounded watch. A tool sees no hostname, upload URL or credential.
 */
export interface FileTransferer {
  /** Starts a transfer and returns its first status. Throws where a transfer to the same path has not ended. */
  start(request: FileTransferRequest): FileTransferStatus;
  /** Every transfer started here, oldest first. */
  list(): FileTransferStatus[];
  /** Transfer `id` once it ends or `waitMs` has passed, whichever is first; null for an id never started here. */
  watch(id: string, waitMs: number): Promise<FileTransferStatus | null>;
}

/** What a {@link ConsoleSocket} reports. None is called before the opener returns. */
export interface ConsoleSocketHandlers {
  onOpen(): void;
  /** One frame: a text frame as a string, a binary frame as bytes the caller may keep. */
  onMessage(data: string | Uint8Array): void;
  /** The socket closed, from either end. */
  onClose(): void;
  onError(error: unknown): void;
}

/** One open WebSocket. */
export interface ConsoleSocket {
  /**
   * Sends a string as a text frame and bytes as a binary frame. Only called
   * after `onOpen`. Throws where the socket is no longer open, rather than
   * dropping the frame. A property, not a method, so an implementation that
   * takes only strings fails to compile.
   */
  send: (data: string | Uint8Array) => void;
  /** Closes the socket; safe to call more than once. */
  close(): void;
}

/**
 * Opens one WebSocket to `url`. Injected like {@link ContentFetcher}, because
 * TLS trust is the adapter's policy. The URL carries no credential: the auth
 * token travels in the first frame sent, which an implementation must not log.
 */
export type ConsoleSocketOpener = (url: string, handlers: ConsoleSocketHandlers) => ConsoleSocket;

/** What one wait on a console collected. */
export interface ConsoleCapture {
  /** The bytes the console sent, as sent, at most the session's `maxBytes`. */
  bytes: Uint8Array;
  /** True when the byte bound ended the wait: output after it was not read. */
  truncated: boolean;
  /** True when the console closed, from either end, before the wait ended. */
  ended: boolean;
}

/** One attached console. */
export interface ConsoleSession {
  /**
   * Waits up to `waitMs` and answers what the console sent since attaching or
   * the previous collect. Ends early at the byte bound or when the console ends.
   */
  collect(waitMs: number): Promise<ConsoleCapture>;
  /**
   * Sends `input` to the console as typed, its UTF-8 bytes in one binary
   * frame. Throws a `SerialConsoleError` where the console has already ended.
   */
  send(input: string): void;
  /** Detaches; safe to call more than once. */
  close(): void;
}

/**
 * Attaches to the serial console of a libvirt VM on one system. A tool sees
 * only this, never a hostname, socket URL or token.
 */
export interface VmConsoleAttacher {
  /**
   * A fresh attach to VM `vmId`'s serial console, keeping at most `maxBytes`
   * per collect, resolved only once it has stayed up for a moment. Rejects
   * with a `SerialConsoleError` when it cannot attach, or every attach ends.
   */
  attach(vmId: number, maxBytes: number): Promise<ConsoleSession>;
  /** Where present, keeps consoles attached in the background and their recent output. */
  kept?: KeptConsoles;
}

/**
 * What a kept console holds from a cursor on. Positions count the bytes kept
 * since keeping began, including those since dropped.
 */
export interface KeptOutput {
  /** The bytes kept from `start`, at most the read's `maxBytes`. */
  bytes: Uint8Array;
  /** The position of the first byte: the cursor asked for, or the oldest kept where it was dropped. */
  start: number;
  /** The position after the last byte: the cursor for the next read. */
  end: number;
  /** Bytes between the cursor asked for (or the latest attach) and `start` that were dropped as the buffer filled. */
  dropped: number;
  /** Bytes kept past `end` that `maxBytes` left out. */
  remaining: number;
  /** Points within the bytes where output may be missing: a re-attach, or a read that hit its bound. */
  gaps: number;
  /** True once the console has ended and nothing is attached to keep more. */
  ended: boolean;
}

/** How a console is kept, if at all. */
export type KeptState = 'KEEPING' | 'ENDED' | null;

/** Consoles kept attached in the background, one per VM, each keeping a bounded history. */
export interface KeptConsoles {
  /** `KEEPING` while attached, `ENDED` once the console ended with output still kept, null where nothing is kept. */
  state(vmId: number): KeptState;
  /**
   * Starts keeping VM `vmId`'s console, resolved once attached; an ended one is
   * attached again, its output kept and a read with no cursor starting at the
   * new attach. Rejects as `attach` does.
   */
  start(vmId: number): Promise<void>;
  /**
   * What is kept from `from` on or, where it is null, from where the latest
   * attach began: the start of keeping, or the re-attach after the console
   * ended. Output dropped since then counts as `dropped`.
   * Answers at once where anything is kept past it; otherwise waits up to
   * `waitMs`, ending early at `maxBytes` or the console ending. Throws where
   * nothing is kept for the VM or `from` is past what was.
   */
  read(vmId: number, from: number | null, maxBytes: number, waitMs: number): Promise<KeptOutput>;
  /**
   * Detaches and forgets what was kept. Positions go on from where it stopped,
   * so a cursor from before reads as dropped output, never as the new output,
   * and the next keeping starts with a gap.
   */
  stop(vmId: number): void;
  /** Stops every kept console, as the system is closed. */
  stopAll(): void;
}

/** One tool execution, as reported to the {@link AuditSink}. */
export interface AuditEvent {
  /** Milliseconds since epoch. */
  at: number;
  tool: string;
  /**
   * `plan` and `execute` for the two phases of a mutating tool, `read`
   * otherwise. `denied` records a refused attempt: a missing role, a
   * single-system tool aimed at several, arguments that failed validation, or a
   * rejected confirmation token.
   */
  phase: 'read' | 'plan' | 'execute' | 'denied';
  mutating: boolean;
  /**
   * Tool arguments (reserved executor arguments stripped). On a `denied` event
   * each value is `[redacted]`, except where only the token was rejected, whose
   * arguments had passed validation.
   */
  args: Record<string, unknown>;
  /**
   * Per-system outcome: `ok`, the error message, or, where the call returned but
   * a job it started ended in a state other than SUCCESS or FINISHED, that job's id, state
   * and error.
   */
  outcomes: { system: string; outcome: string }[];
}

export interface AuditSink {
  /**
   * May be async. A failure, thrown or rejected, never alters tool-call control
   * flow; the executor routes it to its onAuditError handler, so an applied
   * mutation never looks failed and is never retried.
   */
  record(event: AuditEvent): void | Promise<void>;
}

export const noopAuditSink: AuditSink = {
  record: () => undefined,
};

/** A development sink writing each event to stderr. */
export const consoleAuditSink: AuditSink = {
  record: (event) => {
    console.error(`[audit] ${JSON.stringify(event)}`);
  },
};
