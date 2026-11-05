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

/** One tool execution, as reported to the {@link AuditSink}. */
export interface AuditEvent {
  /** Milliseconds since epoch. */
  at: number;
  tool: string;
  /**
   * `plan` and `execute` for the two phases of a mutating tool, `read`
   * otherwise. `denied` records a refused attempt: a role-denied mutating call
   * or a rejected confirmation token.
   */
  phase: 'read' | 'plan' | 'execute' | 'denied';
  mutating: boolean;
  /** Tool arguments (reserved executor arguments stripped). */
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
