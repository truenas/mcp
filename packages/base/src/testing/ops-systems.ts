import { vi } from 'vitest';
import { concat, delay, EMPTY, NEVER, Observable, of, throwError } from 'rxjs';
import {
  TrueNasApiClientV2510,
  TrueNasApiClientV27,
  TrueNasApiClientV28,
} from '@truenas/api-client';
import type { ApiVersion, OperationMappings } from '@truenas/api-client';
import type { SystemHandle, ToolContext } from '@/catalog/tool';

/**
 * A `SystemHandle` whose `ops` is the CLIENT'S OWN version mapping, running over
 * a faked `api` seam.
 *
 * The real mapping runs because what each version emits is not obvious: v27+
 * `containerStart` emits `null` and never a job, and v27+ `containerRestart`
 * buffers the stop job's updates through `toArray()` and emits nothing until
 * the stop job has finished, then a `null`. A hand-written fake of `ops` could
 * be wrong about all of it and still pass.
 *
 * The client is closed before it is handed back: its constructor starts a
 * 20-second ping `interval` that would hold the vitest worker open. `ops` still
 * works, since the mappings read `this.api` at call time. No socket is opened;
 * the clients are constructed with `enabled` false.
 */

/** The versions whose `ops` mapping this fixture can drive. */
export type OpsVersion = 'v25.10.0' | 'v27.0.0' | 'v28.0.0';

/**
 * One answer from the faked `api` seam. `emits: []` completes without
 * emitting; `hangs` never completes and reaches a watch's bound; `completes:
 * false` is a job that reported progress and has not finished, which reaches
 * `container_stop` as progress and `container_restart` as nothing.
 */
export type OpsAnswer =
  | { emits: unknown[]; completes?: boolean; thenFails?: unknown; delayMs?: number }
  | { fails: unknown }
  | { hangs: true };

/**
 * What each middleware method answers, in order, so a read before and after a
 * call can differ. A queue shorter than the number of reads repeats its last entry.
 */
export type OpsAnswers = Partial<Record<string, OpsAnswer | OpsAnswer[]>>;

/** What `opsSystem` hands back: the context, and the three spies under `ops`. */
export interface OpsSystem {
  ctx: ToolContext;
  /** `api.query`, which `containerQuery` dials on every version. */
  query: ReturnType<typeof vi.fn>;
  /** `api.call`, which v27+ dials for the synchronous `container.start`. */
  call: ReturnType<typeof vi.fn>;
  /** `api.job`, which every other operation dials. */
  job: ReturnType<typeof vi.fn>;
}

/** The parsed version record the client is constructed with. */
function apiVersion(version: OpsVersion): ApiVersion {
  const [year, minor, patch] = version.slice(1).split('.');
  return {
    version,
    year: Number(year),
    minor: Number(minor),
    patch: Number(patch),
    websocketPath: `/api/${version}`,
  };
}

/** The observable one queued answer becomes. */
function answerOf(answer: OpsAnswer): Observable<unknown> {
  if ('fails' in answer) return throwError(() => answer.fails);
  if ('hangs' in answer) return NEVER;
  const immediate = answer.emits.length === 0 ? EMPTY : of(...answer.emits);
  // Completion is delayed too: a job that outlives a watch and then finishes.
  const emitted = answer.delayMs === undefined ? immediate : immediate.pipe(delay(answer.delayMs));
  if ('thenFails' in answer) {
    return concat(
      emitted,
      throwError(() => answer.thenFails),
    );
  }
  return answer.completes === false ? concat(emitted, NEVER) : emitted;
}

/**
 * A client of the version named, with the real `ops` mapping over a fake `api`.
 * An unanswered method completes empty rather than hanging, so a spec that
 * forgets one fails rather than timing out.
 */
export function opsSystem(version: OpsVersion, answers: OpsAnswers = {}): OpsSystem {
  const taken: Record<string, number> = {};
  const answer = (method: string): Observable<unknown> => {
    const queued = answers[method];
    if (queued === undefined) return EMPTY;
    const queue = Array.isArray(queued) ? queued : [queued];
    const index = Math.min(taken[method] ?? 0, queue.length - 1);
    taken[method] = (taken[method] ?? 0) + 1;
    return answerOf(queue[index]);
  };
  const query = vi.fn((method: string) => answer(method));
  const call = vi.fn((method: string) => answer(method));
  const job = vi.fn((method: string) => answer(method));

  const spec = apiVersion(version);
  const client =
    version === 'v25.10.0'
      ? new TrueNasApiClientV2510('test-uuid', ['nas.example'], spec, false, 'nas')
      : version === 'v27.0.0'
        ? new TrueNasApiClientV27('test-uuid', ['nas.example'], spec, false, 'nas')
        : new TrueNasApiClientV28('test-uuid', ['nas.example'], spec, false, 'nas');

  // `api` is `readonly`; the mappings read it at call time, so this puts the fake under `ops`.
  Object.defineProperty(client, 'api', { value: { query, call, job }, writable: true });
  client.close();

  const system = { name: 'nas', client } as unknown as SystemHandle;
  return { ctx: { system }, query, call, job };
}

/** The `ops` mapping alone: a system whose negotiated version cannot be read. */
export function opsSystemWithoutVersion(version: OpsVersion, answers: OpsAnswers = {}): OpsSystem {
  const built = opsSystem(version, answers);
  const client = built.ctx.system.client as unknown as { ops: OperationMappings };
  const system = { name: 'nas', client: { ops: client.ops } } as unknown as SystemHandle;
  return { ...built, ctx: { system } };
}
