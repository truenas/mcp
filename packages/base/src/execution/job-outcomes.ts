import { Observable, tap } from 'rxjs';
import { SystemHandle } from '@/catalog/tool';
import { guardMethods, OPS_READS } from '@/execution/system-deadline';

/** One system's handle for one call, and the jobs that call started and saw end in failure. */
export interface ObservedSystem {
  system: SystemHandle;
  /** One sentence per job this call started that ended in a state other than SUCCESS or FINISHED. */
  failures: () => string[];
}

/**
 * Wraps a system's client to see how the jobs a call STARTS end, so the
 * executor can tell a call that returned from one whose job failed: a tool
 * reports a failed job as data, and the call itself then looks like success.
 *
 * A job counts as this call's where its id came from `callAndGetJobId`, or
 * where it came out of `api.job` or a `client.ops` operation, which start the
 * job themselves. `trackJob` on any other id is following someone else's job,
 * as `job_abort` does, and is not counted. A job counts as failed only where its
 * tracking COMPLETED with a readable state that is not SUCCESS or FINISHED,
 * the two the job-backed tools read as success; a watch that
 * ended first established nothing, and is not a failure.
 */
export function observeJobs(handle: SystemHandle): ObservedSystem {
  const started = new Set<number>();
  const failures: string[] = [];
  const followed = (source: Observable<unknown>, own: (id: unknown) => boolean): Observable<unknown> => {
    let last: unknown = undefined;
    return source.pipe(
      tap({
        next: (value) => {
          last = value;
        },
        complete: () => {
          const failure = failureOf(last, own);
          if (failure !== null) failures.push(failure);
        },
      }),
    );
  };
  const ownJob = (): boolean => true;
  const startedHere = (id: unknown): boolean => typeof id === 'number' && started.has(id);

  const client = handle.client;
  const api = guardMethods(client.api, (name, source) => {
    if (name === 'callAndGetJobId') {
      return source.pipe(tap((id) => typeof id === 'number' && started.add(id)));
    }
    if (name === 'trackJob') return followed(source, startedHere);
    if (name === 'job') return followed(source, ownJob);
    return source;
  });
  const ops = guardMethods(client.ops, (name, source) =>
    OPS_READS.has(name) ? source : followed(source, ownJob),
  );
  const observed = new Proxy(client, {
    get(target, property) {
      if (property === 'api') return api;
      if (property === 'ops') return ops;
      return Reflect.get(target, property) as unknown;
    },
  });
  return { system: { ...handle, client: observed }, failures: () => [...failures] };
}

/** The states the job-backed tools read as a success; the core must not call one of them a failure. */
const JOB_SUCCESS_STATES: ReadonlySet<string> = new Set(['SUCCESS', 'FINISHED']);

/** The sentence for a job record that ended in failure, or null where it did not or is not this call's. */
function failureOf(record: unknown, own: (id: unknown) => boolean): string | null {
  if (typeof record !== 'object' || record === null) return null;
  const job = record as Record<string, unknown>;
  const state = job['state'];
  if (typeof state !== 'string' || JOB_SUCCESS_STATES.has(state) || !own(job['id'])) return null;
  const id = typeof job['id'] === 'number' ? `Job ${job['id']}` : 'A job';
  const error = typeof job['error'] === 'string' && job['error'] !== '' ? `: ${job['error']}` : '';
  return `${id} ended ${state}${error}`;
}
