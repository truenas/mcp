import { SystemHandle } from '@/catalog/tool';
import { observeJobs } from '@/execution/job-outcomes';
import { guardSystem } from '@/execution/system-deadline';
import { isUnavailable, ResolvedSystem, unavailableMessage } from '@/registry/system-registry';

/** Structured failure for one system's slice of an operation (V5.3). */
export interface SystemError {
  /** Human-readable, LLM-interpretable message. Always present. */
  message: string;
  /**
   * TrueNAS error name (e.g. `EINVAL`) when the failure carried one. Currently
   * null for API failures: @truenas/api-client flattens JSON-RPC errors to a
   * plain message before they reach the core — populating this needs the
   * client to expose the structured error (upstream change).
   */
  errname: string | null;
  /** Numeric errno when the failure carried one. See {@link SystemError.errname}. */
  errno: number | null;
}

/**
 * Outcome of one system's slice of a multi-system operation. Partial failure
 * is a first-class result, not an exception (V5.5): `A: created, B: failed
 * (parent dataset missing)` comes back as two entries.
 */
export type SystemResult<T> =
  | {
      system: string;
      status: 'SUCCESS';
      value: T;
      /**
       * Present only where a job this call started ended in a state other than
       * SUCCESS or FINISHED, one sentence per job. The tool returned, and reports the job in
       * `value`; this is what keeps the call from counting as a success.
       */
      jobFailures?: string[];
    }
  | { system: string; status: 'ERROR'; error: SystemError };

/** Whether a system's part of a call succeeded: it returned, and no job it started failed. */
export function succeeded(result: SystemResult<unknown>): boolean {
  return result.status === 'SUCCESS' && result.jobFailures === undefined;
}

/**
 * Reads whatever shape the client threw into the one structured form the core
 * reports failures in. Exported so the content seam reads a thrown API error
 * the same way the fan-out does, rather than growing a second reader that can
 * drift from this one.
 */
export function toSystemError(error: unknown): SystemError {
  const message = error instanceof Error ? error.message : String(error);
  const source = (
    typeof error === 'object' && error !== null ? error : {}
  ) as Record<string, unknown>;
  const errname = source['errname'];
  const errno = source['errno'];
  return {
    message,
    errname: typeof errname === 'string' ? errname : null,
    errno: typeof errno === 'number' ? errno : null,
  };
}

export interface FanOutOptions {
  /**
   * The call changes the systems. A system given up on part-way is then
   * reported as an unknown outcome rather than as a plain failure, since its
   * change may already have been applied.
   */
  mutation?: boolean;
}

/**
 * Runs `fn` once per system, concurrently, capturing per-system failures. An
 * unavailable system is an ERROR entry saying why, and `fn` is not called. A
 * system that stops answering is given up on (see `guardSystem`) and is an
 * ERROR entry saying it did not respond, without holding up the others.
 */
export async function fanOut<T>(
  systems: ResolvedSystem[],
  fn: (system: SystemHandle) => Promise<T>,
  options: FanOutOptions = {},
): Promise<SystemResult<T>[]> {
  return Promise.all(
    systems.map(async (system): Promise<SystemResult<T>> => {
      if (isUnavailable(system)) {
        return {
          system: system.name,
          status: 'ERROR',
          error: { message: unavailableMessage(system), errname: null, errno: null },
        };
      }
      return runGuarded(system, fn, options.mutation === true);
    }),
  );
}

async function runGuarded<T>(
  handle: SystemHandle,
  fn: (system: SystemHandle) => Promise<T>,
  mutation: boolean,
): Promise<SystemResult<T>> {
  const guard = guardSystem(handle);
  const jobs = observeJobs(guard.system);
  const running = Promise.resolve().then(() => fn(jobs.system));
  // A run given up on settles after its result is reported, and nothing reads it.
  running.catch(() => undefined);
  let result: SystemResult<T>;
  try {
    const value = await Promise.race([running, guard.expired]);
    const failures = jobs.failures();
    result = {
      system: handle.name,
      status: 'SUCCESS',
      value: value as T,
      ...(failures.length > 0 ? { jobFailures: failures } : {}),
    };
  } catch (error) {
    result = { system: handle.name, status: 'ERROR', error: toSystemError(error) };
  } finally {
    guard.release();
  }
  // Whatever the tool made of the failed request, the system was given up on.
  const reason = guard.reason();
  return reason === null ? result : notResponding(handle.name, reason, mutation);
}

/** The ERROR entry for a system given up on, saying what that leaves unknown. */
function notResponding(system: string, reason: string, mutation: boolean): SystemResult<never> {
  const message =
    `System "${system}" did not respond: ${reason}. No new request is made to it for this call.` +
    (mutation
      ? ' The outcome there is UNKNOWN: the change may or may not have been applied, ' +
        'and an operation already under way is left to finish. Read its current state before retrying.'
      : '');
  return { system, status: 'ERROR', error: { message, errname: null, errno: null } };
}
