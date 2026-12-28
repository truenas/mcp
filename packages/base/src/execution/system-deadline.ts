import { ConnectionLostError } from '@truenas/api-client';
import {
  catchError,
  defer,
  EMPTY,
  firstValueFrom,
  isObservable,
  Observable,
  ReplaySubject,
  takeUntil,
  tap,
  throwError,
  timeout,
  timer,
} from 'rxjs';
import { SystemHandle } from '@/catalog/tool';

/** How long one request to a system may go unanswered before the system is given up on. */
export const RESPONSE_DEADLINE_MS = 30_000;

/**
 * How long one system's part of a call may take in all. A backstop above the
 * tools' own bounds (a 30-second job watch with reads on either side), for the
 * streams the response deadline cannot time: job tracking, event sources and
 * `client.ops` operations, which legitimately stay quiet for a while.
 */
export const CALL_CEILING_MS = 120_000;

/**
 * The `client.api` verbs answered by exactly one reply, so a silence longer
 * than {@link RESPONSE_DEADLINE_MS} means the system is not answering.
 */
const SINGLE_REPLY = new Set(['call', 'query', 'queryOne', 'queryCount', 'callAndGetJobId', 'generateToken']);

/** The `client.ops` reads, each answered by exactly one reply. Every other `ops` member is an operation. */
export const OPS_READS = new Set(['containerQuery', 'smbStatus']);

/**
 * The `api.call` methods a mutating tool's `execute` makes only to read. Any
 * other `call` counts as a change, so a read missing here errs towards an
 * unknown outcome; never add a method that changes anything.
 */
const CALL_READS = new Set([
  'alert.list',
  'alertclasses.config',
  'auth.me',
  'boot.get_disks',
  'catalog.get_app_details',
  'directoryservices.config',
  'disk.details',
  'docker.config',
  'docker.status',
  'failover.licensed',
  'filesystem.getacl',
  'filesystem.stat',
  'filesystem.statfs',
  'network.configuration.config',
  'sharing.smb.getacl',
  'smb.config',
  'system.boot_id',
  'systemdataset.config',
]);

/** Whether an `api` request may change the system. The query verbs, tracking and events never do. */
function mayChange(verb: string, method: unknown): boolean {
  if (verb === 'call') return typeof method !== 'string' || !CALL_READS.has(method);
  return verb === 'callAndGetJobId' || verb === 'job';
}

/** One system's handle for one call, and how to tell that the system was given up on. */
export interface GuardedSystem {
  /** The handle the tool runs against: the same system, through a guarded client. */
  system: SystemHandle;
  /** Resolves once the system is given up on. Never rejects. */
  expired: Promise<void>;
  /** Why the system was given up on, or null while it has not been. */
  reason: () => string | null;
  /** Stops the ceiling. Requests still running are left alone. */
  release: () => void;
}

/**
 * Wraps a system's client for one call. A single-reply request unanswered
 * within {@link RESPONSE_DEADLINE_MS}, or a call still running at
 * {@link CALL_CEILING_MS}, gives the system up: every request of this call
 * still waiting is unsubscribed, and every later one completes at once
 * without being made.
 *
 * Unsubscribing is what keeps a request from being sent behind the caller's
 * back. The client queues a request made while the socket is down and sends
 * it once one reopens, and unsubscribing is what takes it out of that queue.
 * A request already on the wire cannot be recalled, which is why a mutation
 * given up on has an unknown outcome.
 *
 * A `client.ops` operation already started is the exception: it is left to
 * run, because one can be composed of stages (a v27+ restart is a stop, then a
 * start not yet sent), and unsubscribing it part-way would leave it half done.
 *
 * With `mutation`, a change lost with its socket gives the system up too, since
 * a tool may report that failure as data. A lost read is left to the tool.
 */
export function guardSystem(handle: SystemHandle, options: { mutation?: boolean } = {}): GuardedSystem {
  let reason: string | null = null;
  const aborted = new ReplaySubject<void>(1);
  const giveUp = (why: string): void => {
    if (reason !== null) return;
    reason = why;
    aborted.next();
    aborted.complete();
  };
  const ceiling = timer(CALL_CEILING_MS).subscribe(() =>
    giveUp(`its part of this call did not finish within ${CALL_CEILING_MS / 1000} seconds`),
  );

  const answered = (source: Observable<unknown>): Observable<unknown> =>
    source.pipe(
      takeUntil(aborted),
      timeout({
        first: RESPONSE_DEADLINE_MS,
        with: () => {
          const why = `a request went unanswered for ${RESPONSE_DEADLINE_MS / 1000} seconds`;
          giveUp(why);
          return throwError(() => new Error(`System "${handle.name}" did not respond: ${why}`));
        },
      }),
    );
  const ended = (source: Observable<unknown>): Observable<unknown> => source.pipe(takeUntil(aborted));
  // A started operation is never unsubscribed (see above); only a later one is skipped.
  const started = (source: Observable<unknown>): Observable<unknown> =>
    defer(() => (reason === null ? source : EMPTY));
  // Only a loss before the first answer: after it, the change is known to be under way.
  const changing = (source: Observable<unknown>): Observable<unknown> =>
    defer(() => {
      let answeredOnce = false;
      return source.pipe(
        tap(() => {
          answeredOnce = true;
        }),
        catchError((error: unknown) => {
          if (!answeredOnce && error instanceof ConnectionLostError) {
            giveUp(`the connection was lost before '${error.method}' was answered`);
          }
          return throwError(() => error);
        }),
      );
    });
  const mutation = options.mutation === true;

  const client = handle.client;
  const api = guardMethods(client.api, (name, source, args) => {
    const bounded = SINGLE_REPLY.has(name) ? answered(source) : ended(source);
    return mutation && mayChange(name, args[0]) ? changing(bounded) : bounded;
  });
  const ops = guardMethods(client.ops, (name, source) => {
    if (OPS_READS.has(name)) return answered(source);
    return mutation ? changing(started(source)) : started(source);
  });
  const guarded = new Proxy(client, {
    get(target, property) {
      if (property === 'api') return api;
      if (property === 'ops') return ops;
      return Reflect.get(target, property) as unknown;
    },
  });

  return {
    system: { ...handle, client: guarded },
    expired: firstValueFrom(aborted),
    reason: () => reason,
    release: () => ceiling.unsubscribe(),
  };
}

/** A view of `target` whose methods pass every Observable they return through `guard`. */
export function guardMethods<T extends object>(
  target: T,
  guard: (name: string, source: Observable<unknown>, args: unknown[]) => Observable<unknown>,
): T {
  // `ops` is absent on a client faked without it, and is passed through as it is.
  if (typeof target !== 'object' || target === null) return target;
  return new Proxy(target, {
    get(object, property) {
      const value: unknown = Reflect.get(object, property);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]): unknown => {
        const result: unknown = Reflect.apply(value, object, args);
        return isObservable(result) ? guard(String(property), result, args) : result;
      };
    },
  });
}
