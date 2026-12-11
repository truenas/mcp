import { firstValueFrom } from 'rxjs';
import type { SystemHandle } from '@/catalog/tool';

/**
 * A job-backed call answered as a task. The task is the system and the job,
 * whose record holds its state; the executor that started it keeps only its
 * id, {@link jobTaskId}, to answer for none it did not start.
 */
export interface JobTaskRef {
  system: string;
  jobId: number;
}

/** `<system>:<job id>`, such as `unicorn:48213`. */
export function jobTaskId(ref: JobTaskRef): string {
  return `${ref.system}:${ref.jobId}`;
}

/** The system and job a task id names, or null where it is not one {@link jobTaskId} makes. */
export function parseJobTaskId(taskId: string): JobTaskRef | null {
  const colon = taskId.lastIndexOf(':');
  if (colon <= 0) return null;
  const digits = taskId.slice(colon + 1);
  if (!/^[0-9]{1,15}$/.test(digits)) return null;
  return { system: taskId.slice(0, colon), jobId: Number(digits) };
}

/** The states a job does not move out of, split by what the task reports. */
const COMPLETED_STATES: ReadonlySet<string> = new Set(['SUCCESS', 'FINISHED', 'FAILED']);
const CANCELLED_STATE = 'ABORTED';

/** What a job's state makes of its task: still going, ended (to be finished by the tool), or cancelled. */
export function taskPhase(state: unknown): 'working' | 'ended' | 'cancelled' {
  if (state === CANCELLED_STATE) return 'cancelled';
  // A state this code does not know is not read as an end.
  return typeof state === 'string' && COMPLETED_STATES.has(state) ? 'ended' : 'working';
}

/**
 * The job's record as `core.get_jobs` lists it, or null where the system lists
 * no job with that id. Checked on the response: a dropped filter lists every job.
 */
export async function readJobRecord(system: SystemHandle, jobId: number): Promise<Record<string, unknown> | null> {
  const rows: unknown = await firstValueFrom(system.client.api.query('core.get_jobs', [['id', '=', jobId]]));
  if (!Array.isArray(rows)) throw new Error('core.get_jobs answered with something other than a list');
  for (const row of rows as unknown[]) {
    if (typeof row === 'object' && row !== null && (row as Record<string, unknown>)['id'] === jobId) {
      return row as Record<string, unknown>;
    }
  }
  return null;
}

/** The job's own account of what it is doing, for a task's `statusMessage`. */
export function progressText(record: Record<string, unknown>): string | null {
  const progress = record['progress'];
  if (typeof progress !== 'object' || progress === null) return null;
  const description = (progress as Record<string, unknown>)['description'];
  const percent = (progress as Record<string, unknown>)['percent'];
  const text = typeof description === 'string' && description !== '' ? description : null;
  const share = typeof percent === 'number' && Number.isFinite(percent) ? `${Math.round(percent)}%` : null;
  if (text === null) return share;
  return share === null ? text : `${text} (${share})`;
}

/**
 * The job's start time as its record carries it, compared as written: what
 * tells it from a later job given the same id. Null where it carries none.
 */
export function jobStartedOf(record: Record<string, unknown> | null): string | null {
  const started = record?.['time_started'];
  return started === undefined || started === null ? null : JSON.stringify(started);
}

/** Why a job ended FAILED, for the result that carries its error. */
export function failureSentence(record: Record<string, unknown>, jobId: number): string {
  const error = record['error'];
  return `Job ${jobId} ended FAILED${typeof error === 'string' && error !== '' ? `: ${error}` : ''}`;
}
